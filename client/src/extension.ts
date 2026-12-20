/**
  * This Source Code Form is subject to the terms of the Mozilla Public
  * License, v. 2.0. If a copy of the MPL was not distributed with this
  * file, You can obtain one at http://mozilla.org/MPL/2.0/.
  *
  * Copyright (c) 2011-2024 ETH Zurich.
  */

// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below



//============================================================================//
// NOTE: This extension only works with a version of ViperServer that includes
// an LSP frontend.
//============================================================================//

import * as fs from 'fs';
import * as path from 'path';
import * as rimraf from 'rimraf';
import { createRequire } from 'node:module';
import type { ExtensionContext, FileSystemWatcher, Uri, Position as VscodePosition } from 'vscode';
const require = createRequire(import.meta.url);
const vscode = require('vscode') as typeof import('vscode');
import { URI } from 'vscode-uri';
import { State } from './ExtensionState.js';
import { HintMessage, Commands, StateChangeParams, LogLevel, LogParams, UnhandledViperServerMessageTypeParams, FlushCacheParams, Backend, Position, Range, VerificationNotStartedParams, SetupProjectParams, RemoveDiagnosticsResponse } from './ViperProtocol.js';
import { Log } from './Log.js';
import { Helper } from './Helper.js';
import { locateViperTools } from './ViperTools.js';
import { Color } from './StatusBar.js';
import { VerificationController, TaskType, Task } from './VerificationController.js';
import { ViperApi } from './ViperApi.js';
import { Settings } from './Settings.js';
import { Location } from 'vs-verification-toolbox';
import { DebugCodeActionProvider } from './debug/DebugCodeActionProvider.js';
import { DebugCommands } from './debug/DebugCommands.js';
import { DEBUG_TYPE, ViperDebugAdapterDescriptorFactory, ViperDebugConfigurationProvider } from './debug/ViperDebugAdapter.js';

let fileSystemWatcher: FileSystemWatcher;

let activated = false;

// this method is called when your extension is activated
export async function activate(context: ExtensionContext): Promise<ViperApi> {
    return internalActivate(context)
        .catch(async err => {
            // give the user the choice what to do:
            Log.hint(`Activating the Viper-IDE extension has failed: ${err}`, `Viper`, true);
            // we resolve the promise here such that e.g. updating Viper-IDE actually works:
            return State.viperApi;
        });
}

async function internalActivate(context: ExtensionContext): Promise<ViperApi> {
    if (activated) {
        throw new Error(`Viper-IDE extension is already activated`);
    }
    
    Helper.loadViperFileExtensions();
    Log.log('The ViperIDE is starting up.', LogLevel.Info);
    const ownPackageJson = vscode.extensions.getExtension("viper-admin.viper")!.packageJSON;
    Log.log(`The current version of ${ownPackageJson.displayName} is: v.${ownPackageJson.version}`, LogLevel.Info);
    await Log.initialize();
    State.context = context;
    State.initializeStatusBar(context);
    await cleanViperToolsIfRequested(context);
    const location = await locateViperTools(context);
    registerContextHandlers(context, location);
    // check whether settings are correct and expected files exist:
    const settingsResult = await Settings.checkAndGetSettings(location);
    await Settings.handleSettingsCheckResult(settingsResult);
    State.verificationController = new VerificationController(location);
    fileSystemWatcher = vscode.workspace.createFileSystemWatcher('**/{' + Helper.viperFileEndings.join(",") + "}");
    const startResult = await State.startLanguageServer(context, fileSystemWatcher, location);
    await Settings.handleSettingsCheckResult(startResult);
    State.viperApi = new ViperApi(State.client);
    registerClientHandlers();
    await initializeState(location);
    if (State.unitTest) State.unitTest.extensionActivated();
    activated = true;
    Log.log('Viper IDE is now active.', LogLevel.Info);
    return State.viperApi;
}

export function isActivated(): boolean {
    return activated;
}

async function cleanViperToolsIfRequested(context: ExtensionContext): Promise<void> {
    // start of in a clean state by wiping Viper Tools if this was requested via
	// environment variables. In particular, this is used for the extension tests.
	if (Helper.cleanInstall()) {
        const globalStoragePath = Helper.getGlobalStoragePath(context);
        let files: string[] = [];
        if (fs.existsSync(globalStoragePath)) {
            // only read directory if it actually exists
            files = await fs.promises.readdir(globalStoragePath);
        }
        if (files.length === 0) {
            Log.log(`cleanInstall has been requested but viper tools do not exist yet --> NOP`, LogLevel.Info);
            return;
        }
        Log.log(`cleanInstall has been requested and viper tools already exist --> delete them`, LogLevel.Info);
        // we do not delete `globalStoragePath` but only its content:
        await rimraf.rimraf(path.join(globalStoragePath, '*'), {glob: true});
	}
}

export async function deactivate(): Promise<void> {
    return internalDeactivate()
        .catch(Helper.rethrow(`Deactivating the Viper-IDE extension has failed`));
}

async function internalDeactivate(): Promise<void> {
    if (!activated) {
        // extension is either not activated or has already been deactivated
        return;
    }
    activated = false;

    try {
        Log.log("deactivate", LogLevel.Info);
        await State.dispose();
        Log.log("State disposed", LogLevel.Debug);
        Log.dispose();
        Log.log("Deactivated", LogLevel.Info)
    } catch (e) {
        Log.error("error disposing: " + e);
    }
}

/** deactivates and disposes extension and returns the extension context */
export async function shutdown(): Promise<ExtensionContext> {
    return internalShutdown()
        .catch(Helper.rethrow(`Shutting down the Viper-IDE extension has failed`));
}

async function internalShutdown(): Promise<ExtensionContext> {
    const context = State.context;
    // remove diagnostics as otherwise VSCode will show diagnostics of the extension's
    // current and next run
    await removeDiagnostics(false);
    await deactivate();
    while (context.subscriptions.length > 0) {
        // remove first element (this avoid that we might dispose a subscription multiple times):
        const sub = context.subscriptions.shift();
        try {
            // note that everything can be awaited in JS / TS:
            await sub!.dispose();
		} catch (e) {
			console.error(e);
		}
    }
    return context;
}

export async function restart(): Promise<void> {
    return internalRestart()
        .catch(Helper.rethrow(`Restarting the Viper-IDE extension has failed`));
}

async function internalRestart(): Promise<void> {
    const context = await shutdown();
    await activate(context);
}

function toggleAutoVerify(): void {
    State.autoVerify = !State.autoVerify;
    State.statusBarItem.update("Auto Verify is " + (State.autoVerify ? "on" : "off"), Color.SUCCESS);
}

async function initializeState(location: Location): Promise<void> {
    // set currently open file
    State.handleOpenedFile();
    
    // get backends from configuration and pick first one as the 'default' backend:
    const backends = await Settings.getVerificationBackends(location);
    if (backends.length === 0) {
        throw new Error("no verification backends configured in the settings");
    }
    // awaiting the following promise ensures that the extension is only marked as
    // ready when the default backend has already been set:
    await considerStartingBackend(backends[0]);

    // visually indicate that the IDE is now ready:
    State.statusBarItem.update("ready", Color.READY);
}

function registerContextHandlers(context: ExtensionContext, location: Location): void {
    context.subscriptions.push(vscode.workspace.onDidSaveTextDocument((params) => {
        try {
            State.addToWorklist(new Task({ type: TaskType.Save, uri: params.uri }));
        } catch (e) {
            Log.error("Error handling saved document: " + e);
        }
    }));

    context.subscriptions.push(vscode.workspace.onDidCloseTextDocument((params) => {
        if (State.resetProjectIfRoot(params.uri)) {
            State.updateActive();
        }
        State.removeFileState(params.uri);
        State.addToWorklist(new Task({ type: TaskType.FileClosed, uri: params.uri }));
    }));

    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((event) => {
        // basically all settings have some effect on ViperServer
        // only `advancedFeatures` might be fine to ignore but we simply restart ViperServer
        // for every configuration change:
        // Toggling how the debugger renders a proof obligation must not restart the server, which would
        // throw away the running debug session.
        const onlyDebuggerView = event.affectsConfiguration("viper.debugger")
            && !event.affectsConfiguration("viper.debugger.restrictToFailingMember");
        if (event.affectsConfiguration("viper") && !onlyDebuggerView) {
            Log.updateSettings();
            Log.log(`Viper settings have been changed -> schedule an extension restart`, LogLevel.Info);
            State.addToWorklist(new Task({ type: TaskType.RestartExtension, uri: undefined, manuallyTriggered: false }));
        }
    }));

    //trigger verification texteditorChange
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(async () => {
        try {
            State.handleOpenedFile();
        } catch (e) {
            Log.error("Error handling active text editor change: " + e);
        }
    }));

    //Command Handlers
    //verify
    context.subscriptions.push(vscode.commands.registerCommand('viper.verify', () => {
        if (!State.isReady()) {
            showNotReadyHint();
            return;
        }
        const fileUri = Helper.getActiveVerificationUri();
        if (!fileUri) {
            Log.log("Cannot verify, no document is open.", LogLevel.Info);
        } else if (!Helper.isViperSourceFile(fileUri)) {
            Log.log("Cannot verify the active file, its not a viper file.", LogLevel.Info);
        } else {
            State.addToWorklist(new Task({ type: TaskType.Verify, uri: fileUri, manuallyTriggered: true }));
        }
    }));

    //toggleAutoVerify
    context.subscriptions.push(vscode.commands.registerCommand('viper.toggleAutoVerify', () => toggleAutoVerify()));

    context.subscriptions.push(vscode.commands.registerCommand('viper.flushCache', async () => flushCache(true)));

    context.subscriptions.push(vscode.commands.registerCommand('viper.flushCacheOfActiveFile', async () => flushCache(false)));

    //selectBackend
    context.subscriptions.push(vscode.commands.registerCommand('viper.selectBackend', async (selectBackend) => {
        // get all backends from configuration:
        const backends = await Settings.getVerificationBackends(location);
        // user only needs to be asked if there is any choice:
        let selectedBackend: Backend | undefined;
        if (backends.length === 0) {
            // this path should not be possible because we check during startup that at least 1 backend is configured
            throw new Error(`0 verification backends are configured`);
        } else if (backends.length === 1) {
            selectedBackend = backends[0]; // there is no choice
        } else {
            // ask the user
            let selectedBackendName: string | undefined;
            if (selectBackend) {
                // the user has provided a backend name already so don't ask again
                selectedBackendName = selectBackend;
            } else {
                // no argument provided and thus ask:
                selectedBackendName = await vscode.window.showQuickPick(backends.map(backend => backend.name));
            }
            if (selectedBackendName) {
                // user has chosen a backend
                selectedBackend = backends.find(backend => backend.name === selectedBackendName);
            }
        }

        if (selectedBackend) {
            await considerStartingBackend(selectedBackend);
        } else {
            Log.log("No backend was selected, don't change the backend", LogLevel.Info);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('viper.unpinProject', () => {
        const active = Helper.getActiveFileUri();
        if (active) {
            State.unpinProject(active[0]);
            State.updateActiveInner(null);
            State.addToWorklist(new Task({ type: TaskType.Verify, uri: active[0], manuallyTriggered: false }));
        }
    }));

    //stopVerification
    context.subscriptions.push(vscode.commands.registerCommand('viper.stopVerification', () => {
        if (!State.isReady()) {
            showNotReadyHint();
            return;
        }
        State.addToWorklist(new Task({ type: TaskType.StopVerification, uri: undefined, manuallyTriggered: true }));
    }));

    //open logFile
    context.subscriptions.push(vscode.commands.registerCommand('viper.openLogFile', openLogFile));

    //remove diagnostics of open file
    context.subscriptions.push(vscode.commands.registerCommand('viper.removeDiagnostics', async () => await removeDiagnostics(true)));

    registerDebuggerHandlers(context, location);

    // show currently active (Viper) settings
    context.subscriptions.push(vscode.commands.registerCommand('viper.showSettings', async () => {
        const settings = vscode.workspace.getConfiguration("viper");
        const document = await vscode.workspace.openTextDocument({ language: 'json', content: JSON.stringify(settings, null, 2) });
        await vscode.window.showTextDocument(document, vscode.ViewColumn.Two);
    }));
}

/**
 * Registers the verification debugger: a debug adapter (which runs in ViperServer), the quick fix that starts
 * it for a verification error, and the commands that offer its Debug Console commands from menus.
 */
function registerDebuggerHandlers(context: ExtensionContext, location: Location): void {
    const commands = new DebugCommands();
    context.subscriptions.push(commands);

    context.subscriptions.push(
        vscode.debug.registerDebugAdapterDescriptorFactory(DEBUG_TYPE, new ViperDebugAdapterDescriptorFactory()),
        vscode.debug.registerDebugConfigurationProvider(DEBUG_TYPE, new ViperDebugConfigurationProvider(location)),
        vscode.languages.registerCodeActionsProvider(
            { scheme: 'file', language: 'viper' },
            new DebugCodeActionProvider(),
            { providedCodeActionKinds: DebugCodeActionProvider.providedCodeActionKinds }));

    context.subscriptions.push(
        vscode.commands.registerCommand('viper.debugError',
            (uri?: Uri, position?: VscodePosition, message?: string) => commands.debugError(uri, position, message)),
        vscode.commands.registerCommand('viper.debugProve', () => commands.prove()),
        vscode.commands.registerCommand('viper.debugReset', () => commands.reset()),
        vscode.commands.registerCommand('viper.debugUndo', () => commands.undo()),
        vscode.commands.registerCommand('viper.debugExportSession', () => commands.exportSession()),
        vscode.commands.registerCommand('viper.debugAddAssumption', () => commands.addAssumption(false)),
        vscode.commands.registerCommand('viper.debugAddFreeAssumption', () => commands.addAssumption(true)),
        vscode.commands.registerCommand('viper.debugRemoveAssumption',
            (variable?: Parameters<DebugCommands['removeAssumption']>[0]) => commands.removeAssumption(variable)),
        vscode.commands.registerCommand('viper.debugRemoveChunk',
            (variable?: Parameters<DebugCommands['removeChunk']>[0]) => commands.removeChunk(variable)),
        vscode.commands.registerCommand('viper.debugInstantiate',
            (variable?: Parameters<DebugCommands['instantiate']>[0]) => commands.instantiate(variable)),
        vscode.commands.registerCommand('viper.debugObtainWitness',
            (variable?: Parameters<DebugCommands['obtainWitness']>[0]) => commands.obtainWitness(variable)),
        vscode.commands.registerCommand('viper.debugUnfoldChunk',
            (variable?: Parameters<DebugCommands['unfoldChunk']>[0]) => commands.unfoldChunk(variable)),
        vscode.commands.registerCommand('viper.debugUnfoldPredicate', () => commands.askToFoldOrUnfold(true)),
        vscode.commands.registerCommand('viper.debugFoldPredicate', () => commands.askToFoldOrUnfold(false)),
        vscode.commands.registerCommand('viper.debugSelectProver', () => commands.selectProver()),
        vscode.commands.registerCommand('viper.debugSetTimeout', () => commands.setTimeout()),
        vscode.commands.registerCommand('viper.debugToggleInternal', () => commands.toggle('printInternal')),
        vscode.commands.registerCommand('viper.debugToggleOldHeaps', () => commands.toggle('printOldHeaps')),
        vscode.commands.registerCommand('viper.debugToggleAxioms', () => commands.toggle('printAxioms')),
        vscode.commands.registerCommand('viper.debugToggleTerms',
            () => commands.toggle('printInternalTermRepresentation')),
        vscode.commands.registerCommand('viper.debugSetHierarchyLevel', () => commands.setHierarchyLevel()),
        vscode.commands.registerCommand('viper.debugSetFilter', () => commands.setFilter()),
        vscode.commands.registerCommand('viper.debugFilterByVariable',
            (variable?: Parameters<DebugCommands['filterByVariable']>[0]) => commands.filterByVariable(variable)),
        vscode.commands.registerCommand('viper.debugShowText', () => commands.showText()),
    );
}

function showNotReadyHint(): void {
    Log.hint(`Extension is not yet ready.`, `Viper`, false, true);
}

function registerClientHandlers(): void {
    State.client.onNotification(Commands.StateChange, (params: StateChangeParams) => State.verificationController.handleStateChange(params));
        
    State.client.onNotification(Commands.Hint, (data: HintMessage) => {
        Log.hint(data.message, "Viper", data.showSettingsButton);
    });
        
    State.client.onNotification(Commands.Log, (params: LogParams) => {
        Log.log(params.data, params.logLevel, true);
    });

    // When we don't know how to handle a message, we send it to whoever may be using the ViperApi, because this
    // unexpected message may have been destined for them.
    State.client.onNotification(
        Commands.UnhandledViperServerMessageType,
        (params: UnhandledViperServerMessageTypeParams) => { 
            Log.log(`Received non-standard ViperServer message of type ${params.msgType}.`, LogLevel.Default);
            State.viperApi.notifyServerMessage(params.msgType, params.msg);
        }
    );

    State.client.onRequest(Commands.GetIdentifier, (position: Position) => {
        try {
            const range = vscode.window.activeTextEditor!.document.getWordRangeAtPosition(new vscode.Position(position.line, position.character))
            const identifier = vscode.window.activeTextEditor!.document.getText(range);
            if (identifier.indexOf(" ") > 0) {
                return { identifier: null };
            }
            Log.log(`GetIdentifier: ${identifier}`, LogLevel.LowLevelDebug);
            return { identifier };
        } catch (e) {
            Log.error("Error getting indentifier: " + e);
            return { identifier: null };
        }
    });

    State.client.onRequest(Commands.GetRange, (range: Range) => {
        const inputRange = new vscode.Range(
            new vscode.Position(range.start.line, range.start.character),
            new vscode.Position(range.end.line, range.end.character)
        );
        const rangeText = vscode.window.activeTextEditor!.document.getText(inputRange);
        Log.log(`GetRange: ${rangeText}`, LogLevel.LowLevelDebug);
        return { range: rangeText };
    });

    State.client.onRequest(Commands.GetViperFileEndings, () => {
        Helper.loadViperFileExtensions();
        return { fileEndings: Helper.viperFileEndings};
    });

    State.client.onRequest(Commands.SetupProject, (params: SetupProjectParams) => {
        Log.log(`Setup project with root at ${params.projectUri} containing ${params.otherUris.length} files`, LogLevel.Debug);
        const projectUri = vscode.Uri.parse(params.projectUri);
        State.unpinAllInProject(projectUri);
        params.otherUris.forEach(uri => {
            State.pinFile(projectUri, vscode.Uri.parse(uri));
        });
        State.updateActive();
    });

    State.client.onNotification(Commands.VerificationNotStarted, (params: VerificationNotStartedParams) => {
        try {
            Log.log(`Verification not started for ${path.basename(params.uri)}`, LogLevel.Debug);
            //reset the verifying flag if it is not being verified
            State.viperFiles.forEach(file => {
                file.verifying = false;
            });
            State.isVerifying = false;
            State.addToWorklist(new Task({ type: TaskType.VerificationFailed, uri: URI.parse(params.uri), manuallyTriggered: true }));
        } catch (e) {
            Log.error("Error handling verification not started request: " + e);
        }
    });
}

async function flushCache(allFiles: boolean): Promise<void> {
    if (!State.isReady()) {
        showNotReadyHint();
        return;
    }

    const backend = State.activeBackend;
    if (!backend) {
        Log.hint("Cannot flush cache, no backend is active");
        return;
    }
    try {
        if (allFiles) {
            Log.log(`Request to flush the entire cache for backend ${backend}`, LogLevel.Info);
            const params: FlushCacheParams = { uri: null, backend: backend.name };
            await State.client.sendRequest(Commands.FlushCache, params);
        } else {
            const fileUri = Helper.getActiveVerificationUri();
            if (!fileUri) {
                Log.hint("Cannot flush cache, no active viper file found");
                return;
            }
            Log.log(`Request to flush the cache of ${path.basename(fileUri.fsPath)} and backend ${backend}`, LogLevel.Info);
            const params: FlushCacheParams = { uri: fileUri.fsPath, backend: backend.name };
            await State.client.sendRequest(Commands.FlushCache, params);
        }
    } catch(e) {
        Log.hint(`Flushing backend failed: ${e}`);
    }
}

async function openLogFile(): Promise<void> {
    Log.log("Open logFile located at: " + Log.logFilePath, LogLevel.Info);
    const textDocument = await vscode.workspace.openTextDocument(Log.logFilePath)
        .then(Helper.identity, Helper.rethrow(`Error opening logFile`));
    if (!textDocument) {
        Log.hint("Cannot open the logFile, it is too large to be opened within VSCode.");
    } else {
        await vscode.window.showTextDocument(textDocument, vscode.ViewColumn.Two)
            .then(Helper.identity, Helper.rethrow(`vscode.window.showTextDocument call failed while opening the logfile`));
        Log.log("Showing logfile succeeded", LogLevel.Debug);
        if (State.unitTest) {
            State.unitTest.logFileOpened();
        }
    }
}

function considerStartingBackend(newBackend: Backend): Promise<void> {
    // we can't compare `newBackend` with the currently active backend because
    // there might be other `StartBackend` tasks in the worklist
    return new Promise((resolve, reject) => {
        State.addToWorklist(new Task({
            type: TaskType.StartBackend,
            backend: newBackend,
            manuallyTriggered: true,
            forceRestart: false,
            resolve: resolve,
            reject: reject,
        }));
    });
}

async function removeDiagnostics(activeFileOnly: boolean): Promise<RemoveDiagnosticsResponse | undefined> {
    let uri: string;
    if (activeFileOnly) {
        const active = Helper.getActiveFileUri();
        if (active) {
            uri = active[0].toString();
            Log.log(`Requesting diagnostics removal for ${uri}`, LogLevel.Debug);
            return State.client.sendRequest(Commands.RemoveDiagnostics, { uri })
        } else {
            return Promise.resolve({ success: false });
        }
    }
}
