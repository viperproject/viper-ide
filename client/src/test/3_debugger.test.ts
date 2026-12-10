import assert from 'assert';
import type { CodeAction, DebugSession, Diagnostic, TextDocument, Uri } from 'vscode';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const vscode = require('vscode') as typeof import('vscode');
import TestHelper, { SETUP_TIMEOUT } from './TestHelper.js';

const DEBUG_ERROR = 'debugError.vpr';
const DEBUG_FOLD = 'debugFold.vpr';
const DEBUG_SPEC = 'debugSpec.vpr';
const DEBUG_FORALL = 'debugForall.vpr';
const DEBUG_EXISTS = 'debugExists.vpr';

/** The DAP messages the debug adapter has sent, recorded with a debug adapter tracker. */
const sentMessages: { type: string; event?: string; body?: Record<string, unknown> }[] = [];

/**
 * Tests of the verification debugger, which is a regular VS Code debug session whose debug adapter runs in
 * ViperServer. Starting a session re-verifies the file with debugging enabled, which takes a while, hence the
 * generous timeouts.
 */
suite('Verification debugger', () => {

    suiteSetup(async function() {
        this.timeout(SETUP_TIMEOUT);
        await TestHelper.setup();
        vscode.debug.registerDebugAdapterTrackerFactory('viper', {
            createDebugAdapterTracker: () => ({
                onDidSendMessage: (message: { type: string; event?: string; body?: Record<string, unknown> }) => {
                    sentMessages.push(message);
                },
            }),
        });
    });

    suiteTeardown(async function() {
        await TestHelper.teardown();
    });

    teardown(async function() {
        this.timeout(15000);
        await vscode.debug.stopDebugging();
        // VS Code may still show the source of the last stopped frame after stopping, which would change the active
        // file (and thereby cancel the verification) of the next test.
        await waitFor(() => vscode.debug.activeDebugSession === undefined ? true : undefined, 10000,
            'the debug session to terminate');
        await TestHelper.wait(1000);
        sentMessages.length = 0;
    });

    test('Offers a quick fix on a verification error', async function() {
        this.timeout(60000);
        const document = await TestHelper.openAndVerify(DEBUG_ERROR);
        const diagnostic = await waitForVerificationError(document.uri);

        const actions = await vscode.commands.executeCommand<CodeAction[]>(
            'vscode.executeCodeActionProvider', document.uri, diagnostic.range);
        assert(actions.some(a => a.title === 'Debug this verification error'),
            `expected a debug quick fix, got: ${actions.map(a => a.title).join(', ')}`);
    });

    test('Stops at the verification error and shows its proof obligation', async function() {
        this.timeout(120000);
        const { session, threadId } = await debugFirstError();

        const { stackFrames } = await session.customRequest('stackTrace', { threadId }) as
            { stackFrames: { id: number; line: number; source?: { path?: string } }[] };
        assert.strictEqual(stackFrames[0].line - 1, (await firstError()).range.start.line,
            'the frame should be at the verification error');

        const scopes = await scopesOf(session, stackFrames[0].id);
        for (const name of ['Assertion', 'Assumptions', 'Store', 'Branch conditions']) {
            assert(scopes.some(s => s.name === name), `expected a scope '${name}', got: ${scopes.map(s => s.name).join(', ')}`);
        }
        const store = await variablesOf(session, scopes.find(s => s.name === 'Store')!.variablesReference);
        assert(store.length > 0, 'the store should not be empty');
    });

    test('Adds a free assumption and refreshes the variables', async function() {
        this.timeout(120000);
        const { session, threadId } = await debugFirstError();
        const assumptionsBefore = await assumptionsOf(session, threadId);

        const response = await session.customRequest('viperCommand', { command: ':assume i > 3' }) as { ok: boolean };
        assert(response.ok, 'adding the assumption failed');
        assert(sentMessages.some(m => m.event === 'invalidated'), 'the variables should have been invalidated');

        const assumptionsAfter = await assumptionsOf(session, threadId) as
            { name: string; value: string; type?: string; variablesReference: number }[];
        assert(assumptionsAfter.length > assumptionsBefore.length,
            `expected more assumptions than ${assumptionsBefore.length}, got ${assumptionsAfter.length}`);
        // The assumptions the user added are marked, and their hover names the command that added them.
        const namesBefore = new Set(assumptionsBefore.map(v => v.name));
        const added = assumptionsAfter.filter(v => !namesBefore.has(v.name));
        assert(added.length > 0 && added.every(v =>
            /^\[\d+\]$/.test(v.name) && v.value.startsWith('✎ ') && v.type === 'added by: assume i > 3'),
            `expected the added assumptions, got: ${JSON.stringify(added)}`);
    });

    test('Undoes an added assumption', async function() {
        this.timeout(120000);
        const { session, threadId } = await debugFirstError();
        const assumptionsBefore = await assumptionsOf(session, threadId);

        const added = await session.customRequest('viperCommand', { command: ':assume i > 3' }) as { ok: boolean };
        assert(added.ok, 'adding the assumption failed');

        const undone = await session.customRequest('viperCommand', { command: ':undo' }) as { ok: boolean; message: string };
        assert(undone.ok, `undoing the assumption failed: ${undone.message}`);
        assert(/Undid 'assume i > 3'/.test(undone.message), `expected the undone command to be named, got: ${undone.message}`);

        const assumptionsAfter = await assumptionsOf(session, threadId);
        assert.deepStrictEqual(assumptionsAfter.map(v => v.name), assumptionsBefore.map(v => v.name),
            'undoing the assumption should restore the original assumptions');

        const undoneAgain = await session.customRequest('viperCommand', { command: ':undo' }) as { ok: boolean; message: string };
        assert(!undoneAgain.ok, 'there should be nothing left to undo');
    });

    test('Shows a counterexample that follows added assumptions', async function() {
        this.timeout(120000);
        const { session, threadId } = await debugFirstError();
        const valuesOfI = async (): Promise<string[]> => {
            const { stackFrames } = await session.customRequest('stackTrace', { threadId }) as { stackFrames: { id: number }[] };
            const scopes = await scopesOf(session, stackFrames[0].id);
            const ce = scopes.find(s => s.name.startsWith('Counterexample'));
            assert(ce, `no counterexample was computed, got scopes: ${scopes.map(s => s.name).join(', ')}`);
            const sections = await variablesOf(session, ce.variablesReference);
            const values = await Promise.all(sections.map(s => variablesOf(session, s.variablesReference)));
            return values.flat().filter(v => v.name === 'i').map(v => v.value);
        };
        assert((await valuesOfI()).length > 0, 'the counterexample should contain a value for i');

        await session.customRequest('viperCommand', { command: ':assume i == 4' });
        await session.customRequest('viperCommand', { command: ':prove' });
        assert((await valuesOfI()).includes('4'), 'the counterexample should satisfy the added assumption');
    });

    test('Pauses at a breakpoint on every path and checks expressions there', async function() {
        this.timeout(120000);
        const document = await TestHelper.openAndVerify(DEBUG_ERROR);
        // Both branches of the conditional reach the assertion on line 12 (0-based: 11).
        const breakpoint = new vscode.SourceBreakpoint(new vscode.Location(document.uri, new vscode.Position(11, 0)));
        vscode.debug.addBreakpoints([breakpoint]);
        try {
            const started = await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(document.uri), {
                type: 'viper', request: 'launch', name: 'Debug the current Viper file', program: document.uri.fsPath,
            });
            assert(started, 'the debug session did not start');
            const session = vscode.debug.activeDebugSession!;

            const results: string[] = [];
            for (let hit = 1; hit <= 2; hit++) {
                const stopped = await waitFor(() => sentMessages.filter(m => m.event === 'stopped')[hit - 1],
                    110000, `breakpoint hit ${hit}`);
                assert.strictEqual(stopped.body!.reason, 'breakpoint');
                const threadId = stopped.body!.threadId as number;
                const { stackFrames } = await session.customRequest('stackTrace', { threadId }) as
                    { stackFrames: { id: number; line: number }[] };
                assert.strictEqual(stackFrames[0].line, 12, 'the verification should be paused at the assertion');
                const { result } = await session.customRequest('evaluate',
                    { expression: 'x.f > 5', context: 'repl', frameId: stackFrames[0].id }) as { result: string };
                results.push(result);
                await session.customRequest('continue', { threadId });
            }
            assert(results.includes('holds') && results.some(r => r.startsWith('does not hold')),
                `the assertion holds on one path but not on the other, got: ${results.join(', ')}`);

            // Once the verification has finished, the debugger stops at the verification error.
            const failure = await waitFor(() => sentMessages.filter(m => m.event === 'stopped')[2], 60000, 'the failure');
            assert.strictEqual(failure.body!.reason, 'exception');
        } finally {
            vscode.debug.removeBreakpoints([breakpoint]);
        }
    });

    test('Stops at a conditional breakpoint only where the condition may hold', async function() {
        this.timeout(120000);
        const document = await TestHelper.openAndVerify(DEBUG_ERROR);
        // On the then-branch, i > 5 and i may be 7; on the else-branch, i <= 5, so `i == 7` is provably false.
        const breakpoint = new vscode.SourceBreakpoint(
            new vscode.Location(document.uri, new vscode.Position(11, 0)), true, 'i == 7');
        vscode.debug.addBreakpoints([breakpoint]);
        try {
            const started = await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(document.uri), {
                type: 'viper', request: 'launch', name: 'Debug the current Viper file', program: document.uri.fsPath,
            });
            assert(started, 'the debug session did not start');
            const session = vscode.debug.activeDebugSession!;
            const first = await waitFor(() => sentMessages.filter(m => m.event === 'stopped')[0], 110000, 'the breakpoint');
            assert.strictEqual(first.body!.reason, 'breakpoint');
            await session.customRequest('continue', { threadId: first.body!.threadId });
            const second = await waitFor(() => sentMessages.filter(m => m.event === 'stopped')[1], 60000, 'the failure');
            assert.strictEqual(second.body!.reason, 'exception', 'the else-branch should not stop at the breakpoint');
        } finally {
            vscode.debug.removeBreakpoints([breakpoint]);
        }
    });

    test('Steps from a breakpoint to the next statement of the path', async function() {
        this.timeout(120000);
        const document = await TestHelper.openAndVerify(DEBUG_ERROR);
        // The assignment in the then-branch (line 8, 0-based: 7) is followed by the assertion on line 12.
        const breakpoint = new vscode.SourceBreakpoint(new vscode.Location(document.uri, new vscode.Position(7, 0)));
        vscode.debug.addBreakpoints([breakpoint]);
        try {
            const started = await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(document.uri), {
                type: 'viper', request: 'launch', name: 'Debug the current Viper file', program: document.uri.fsPath,
            });
            assert(started, 'the debug session did not start');
            const session = vscode.debug.activeDebugSession!;
            const lineOfStop = async (stop: number): Promise<{ reason: string; line: number; threadId: number }> => {
                const stopped = await waitFor(() => sentMessages.filter(m => m.event === 'stopped')[stop - 1],
                    110000, `stop ${stop}`);
                const threadId = stopped.body!.threadId as number;
                const { stackFrames } = await session.customRequest('stackTrace', { threadId }) as
                    { stackFrames: { line: number }[] };
                return { reason: stopped.body!.reason as string, line: stackFrames[0].line, threadId };
            };

            const atBreakpoint = await lineOfStop(1);
            assert.strictEqual(atBreakpoint.line, 8);
            await session.customRequest('next', { threadId: atBreakpoint.threadId });
            const afterStep = await lineOfStop(2);
            assert.strictEqual(afterStep.reason, 'step');
            assert.strictEqual(afterStep.line, 12, 'the step should end at the assertion');
        } finally {
            vscode.debug.removeBreakpoints([breakpoint]);
        }
    });

    test('Stops before a precondition is checked at a call and proves it there', async function() {
        this.timeout(120000);
        const document = await TestHelper.openAndVerify(DEBUG_SPEC);
        // The precondition of inc, on line 4 (0-based: 3), is checked at the call in client.
        const breakpoint = new vscode.SourceBreakpoint(new vscode.Location(document.uri, new vscode.Position(3, 0)));
        vscode.debug.addBreakpoints([breakpoint]);
        try {
            const started = await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(document.uri), {
                type: 'viper', request: 'launch', name: 'Debug the current Viper file', program: document.uri.fsPath,
            });
            assert(started, 'the debug session did not start');
            const session = vscode.debug.activeDebugSession!;
            const stopped = await waitFor(() => sentMessages.find(m => m.event === 'stopped'), 110000, 'the breakpoint');
            assert.strictEqual(stopped.body!.reason, 'breakpoint');
            const { stackFrames } = await session.customRequest('stackTrace', { threadId: stopped.body!.threadId }) as
                { stackFrames: { id: number; line: number; name: string }[] };
            assert.strictEqual(stackFrames[0].line, 4);
            assert(stackFrames[0].name.includes('before checking the precondition of `inc`'), stackFrames[0].name);
            const scopes = await scopesOf(session, stackFrames[0].id);
            assert(scopes.some(s => s.name === 'Assertion'), 'the precondition should be the assertion to prove');
            const prove = await session.customRequest('viperCommand', { command: ':prove' }) as { proved?: boolean };
            assert.strictEqual(prove.proved, true, 'the precondition holds at the call');
        } finally {
            vscode.debug.removeBreakpoints([breakpoint]);
        }
    });

    test('Unfolds a predicate of the heap and checks the failure again', async function() {
        this.timeout(120000);
        const document = await TestHelper.openAndVerify(DEBUG_FOLD);
        // The error in readCell, on line 15 (0-based: 14): x.f cannot be read, since cell(x) is folded.
        const diagnostic = await waitFor(() => vscode.languages.getDiagnostics(document.uri)
            .find(d => d.source === 'viper' && d.range.start.line === 14), 20000, 'the error in readCell');
        // Verifying only readCell (the default of the quick fix) would leave cell without a body.
        const started = await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(document.uri), {
            type: 'viper', request: 'launch', name: 'Debug a verification error', program: document.uri.fsPath,
            failure: { line: diagnostic.range.start.line, column: diagnostic.range.start.character, message: diagnostic.message },
            restrictToMember: false,
        });
        assert(started, 'the debug session did not start');
        const stopped = await waitFor(() => sentMessages.find(m => m.event === 'stopped'), 110000, 'the debugger to stop');
        const session = vscode.debug.activeDebugSession!;

        const { stackFrames } = await session.customRequest('stackTrace', { threadId: stopped.body!.threadId }) as
            { stackFrames: { id: number }[] };
        const scopes = await scopesOf(session, stackFrames[0].id);
        const { variables: heap } = await session.customRequest('variables',
            { variablesReference: scopes.find(s => s.name === 'Heap')!.variablesReference }) as
            { variables: { value: string; evaluateName?: string; __vscodeVariableMenuContext?: string }[] };
        const chunk = heap.find(v => v.evaluateName === 'cell(x@1)');
        assert(chunk, `expected the chunk of cell(x@1), got: ${heap.map(v => v.value).join(', ')}`);
        assert.strictEqual(chunk.__vscodeVariableMenuContext, 'predicate', 'the chunk should offer to be unfolded');

        const unfolded = await session.customRequest('viperFold', { predicate: chunk.evaluateName, unfold: true }) as
            { ok: boolean; message: string };
        assert(unfolded.ok, `unfolding failed: ${unfolded.message}`);

        // What the unfold added and removed is marked as such, with the command on hover (the type).
        type Marked = { value: string; type?: string; __vscodeVariableMenuContext?: string };
        const scopesAfter = await scopesOf(session, stackFrames[0].id);
        const variablesOfScope = async (name: string): Promise<Marked[]> => {
            const s = scopesAfter.find(sc => sc.name === name);
            assert(s, `expected a scope '${name}', got: ${scopesAfter.map(sc => sc.name).join(', ')}`);
            return (await session.customRequest('variables', { variablesReference: s.variablesReference }) as
                { variables: Marked[] }).variables;
        };
        const added = (await variablesOfScope('Heap')).find(v => v.value.includes('acc(x@1.f'));
        assert(added && added.value.startsWith('✎ ') && added.type === 'added by: unfold cell(x@1)',
            `expected the chunk of x.f to be marked, got: ${JSON.stringify(added)}`);
        const removed = (await variablesOfScope('Removed in debugger')).find(v => v.value === 'acc(cell(x@1), write)');
        assert(removed && removed.type === 'removed by: unfold cell(x@1)',
            `expected the chunk of cell(x@1) to be shown as removed, got: ${JSON.stringify(removed)}`);
        assert.strictEqual(removed.__vscodeVariableMenuContext, undefined, 'a removed chunk cannot be unfolded');

        // :prove checks the failure again in the current state, in which x.f can now be read.
        const prove = await session.customRequest('viperCommand', { command: ':prove' }) as { proved?: boolean };
        assert.strictEqual(prove.proved, true, 'x.f can be read once cell(x) is unfolded');

        // The chunk of x.f can be removed from its context menu again, after which x.f cannot be read.
        // References are dropped whenever the obligation changes, so the heap is requested afresh each time.
        const heapNow = async (): Promise<(Marked & { name: string })[]> => {
            const s = (await scopesOf(session, stackFrames[0].id)).find(sc => sc.name === 'Heap')!;
            return (await session.customRequest('variables', { variablesReference: s.variablesReference }) as
                { variables: (Marked & { name: string })[] }).variables;
        };
        const heapWithNames = await heapNow();
        const field = heapWithNames.find(v => v.value.includes('acc(x@1.f'));
        assert(field && /^\[h\d+\]$/.test(field.name) && field.__vscodeVariableMenuContext === 'chunk',
            `expected the chunk of x.f to be removable, got: ${JSON.stringify(heapWithNames)}`);
        await vscode.commands.executeCommand('viper.debugRemoveChunk', { variable: field });
        const heapAfterRemoval = await heapNow();
        assert(!heapAfterRemoval.some(v => v.value.includes('acc(x@1.f')),
            `expected the chunk of x.f to be gone, got: ${heapAfterRemoval.map(v => v.value).join(', ')}`);
        const proveAgain = await session.customRequest('viperCommand', { command: ':prove' }) as { proved?: boolean };
        assert.strictEqual(proveAgain.proved, false, 'x.f cannot be read without its chunk');

        // An assumption with permissions adds the chunk back, marked as added by it.
        const assumed = await session.customRequest('viperCommand', { command: ':assume acc(x@1.f)' }) as { ok: boolean };
        assert(assumed.ok, 'assuming acc(x@1.f) failed');
        const heapAfterAssume = await heapNow();
        const assumedField = heapAfterAssume.find(v => v.value.includes('acc(x@1.f'));
        assert(assumedField && assumedField.type === 'added by: assume acc(x@1.f, write)',
            `expected the assumed chunk of x.f, got: ${JSON.stringify(heapAfterAssume)}`);
        const proveAfterAssume = await session.customRequest('viperCommand', { command: ':prove' }) as { proved?: boolean };
        assert.strictEqual(proveAfterAssume.proved, true, 'x.f can be read with the assumed permission');
    });

    test('Instantiates a quantified assumption that no trigger instantiates', async function() {
        this.timeout(120000);
        const document = await TestHelper.openAndVerify(DEBUG_FORALL);
        // The error in method one, on line 14 (0-based: 13): trig(3) does not occur, so g(3) > 0 is unknown.
        const diagnostic = await waitFor(() => vscode.languages.getDiagnostics(document.uri)
            .find(d => d.source === 'viper' && d.range.start.line === 13), 20000, 'the error in method one');
        const started = await vscode.commands.executeCommand<boolean>(
            'viper.debugError', document.uri, diagnostic.range.start, diagnostic.message);
        assert(started, 'the debug session did not start');
        const stopped = await waitFor(() => sentMessages.find(m => m.event === 'stopped'), 110000, 'the debugger to stop');
        const session = vscode.debug.activeDebugSession!;

        const assumptions = await assumptionsOf(session, stopped.body!.threadId as number) as
            { name: string; value: string; __vscodeVariableMenuContext?: string }[];
        // The obligation names the bound variable by its version, e.g. i@1.
        const forall = assumptions.find(v => v.value.startsWith('(forall') && v.value.includes('> 0'));
        assert(forall, `expected the quantified precondition, got: ${assumptions.map(v => v.value).join(', ')}`);
        assert.strictEqual(forall.__vscodeVariableMenuContext, 'quantifiedAssumption',
            'the quantifier should offer to be instantiated');

        const id = forall.name.replace(/^\[|\]$/g, '');
        const instantiated = await session.customRequest('viperCommand', { command: `:instantiate ${id} 3` }) as
            { ok: boolean; message: string };
        assert(instantiated.ok, `instantiating failed: ${instantiated.message}`);
        const prove = await session.customRequest('viperCommand', { command: ':prove' }) as { proved?: boolean };
        assert.strictEqual(prove.proved, true, 'g(3) > 0 follows from the instance');
    });

    test('Obtains a witness of an existential assumption and instantiates a forall with it', async function() {
        this.timeout(120000);
        const document = await TestHelper.openAndVerify(DEBUG_EXISTS);
        // The error in method witness, on line 9 (0-based: 8).
        const diagnostic = await waitFor(() => vscode.languages.getDiagnostics(document.uri)
            .find(d => d.source === 'viper' && d.range.start.line === 8), 20000, 'the error in method witness');
        const started = await vscode.commands.executeCommand<boolean>(
            'viper.debugError', document.uri, diagnostic.range.start, diagnostic.message);
        assert(started, 'the debug session did not start');
        const stopped = await waitFor(() => sentMessages.find(m => m.event === 'stopped'), 110000, 'the debugger to stop');
        const session = vscode.debug.activeDebugSession!;

        const assumptions = await assumptionsOf(session, stopped.body!.threadId as number) as
            { name: string; value: string; __vscodeVariableMenuContext?: string }[];
        const exists = assumptions.find(v => v.value.startsWith('(exists'));
        const forall = assumptions.find(v => v.value.startsWith('(forall') && v.value.includes('==> p('));
        assert(exists && forall, `expected both preconditions, got: ${assumptions.map(v => v.value).join(', ')}`);
        assert.strictEqual(exists.__vscodeVariableMenuContext, 'existentialAssumption',
            'the exists should offer a witness');

        const id = (v: { name: string }): string => v.name.replace(/^\[|\]$/g, '');
        const witness = await session.customRequest('viperCommand', { command: `:witness ${id(exists)}` }) as
            { ok: boolean; message: string };
        assert(witness.ok, `obtaining a witness failed: ${witness.message}`);
        await session.customRequest('viperCommand', { command: `:instantiate ${id(forall)} i_witness@1` });
        const prove = await session.customRequest('viperCommand', { command: ':prove' }) as { proved?: boolean };
        assert.strictEqual(prove.proved, true, 'p holds for the witness, so the exists can be proved');
    });

    test('Refuses to verify while a debug session is open', async function() {
        this.timeout(120000);
        await debugFirstError();
        await TestHelper.verify();
        await TestHelper.wait(2000);
        assert(vscode.debug.activeDebugSession?.type === 'viper', 'the debug session should still be running');
    });
});

/** Opens the test file, starts a debug session for its verification error and waits until it stops there. */
async function debugFirstError(): Promise<{ session: DebugSession; threadId: number; document: TextDocument }> {
    const document = await TestHelper.openAndVerify(DEBUG_ERROR);
    const diagnostic = await waitForVerificationError(document.uri);
    const started = await vscode.commands.executeCommand<boolean>(
        'viper.debugError', document.uri, diagnostic.range.start, diagnostic.message);
    assert(started, 'the debug session did not start');
    const stopped = await waitFor(() => sentMessages.find(m => m.event === 'stopped'), 110000, 'the debugger to stop');
    const session = vscode.debug.activeDebugSession;
    assert(session && session.type === 'viper', 'there is no Viper debug session');
    return { session, threadId: stopped.body!.threadId as number, document };
}

async function firstError(): Promise<Diagnostic> {
    const document = vscode.workspace.textDocuments.find(d => d.fileName.endsWith(DEBUG_ERROR))!;
    return waitForVerificationError(document.uri);
}

async function scopesOf(session: DebugSession, frameId: number): Promise<{ name: string; variablesReference: number }[]> {
    const { scopes } = await session.customRequest('scopes', { frameId }) as
        { scopes: { name: string; variablesReference: number }[] };
    return scopes;
}

async function variablesOf(session: DebugSession, variablesReference: number):
    Promise<{ name: string; value: string; variablesReference: number }[]> {
    const { variables } = await session.customRequest('variables', { variablesReference }) as
        { variables: { name: string; value: string; variablesReference: number }[] };
    return variables;
}

async function assumptionsOf(session: DebugSession, threadId: number): Promise<{ name: string }[]> {
    const { stackFrames } = await session.customRequest('stackTrace', { threadId }) as { stackFrames: { id: number }[] };
    const scopes = await scopesOf(session, stackFrames[0].id);
    return variablesOf(session, scopes.find(s => s.name === 'Assumptions')!.variablesReference);
}

/** Waits until the file has at least one verification error and returns the first one. */
async function waitForVerificationError(uri: Uri, timeoutMs = 20000): Promise<Diagnostic> {
    return waitFor(() => vscode.languages.getDiagnostics(uri)
        .find(d => d.source === 'viper' && d.severity === vscode.DiagnosticSeverity.Error),
        timeoutMs, `a verification error in ${uri.toString()}`);
}

async function waitFor<T>(poll: () => T | undefined, timeoutMs: number, what: string): Promise<T> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const value = poll();
        if (value !== undefined) return value;
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    throw new Error(`timed out waiting for ${what}`);
}
