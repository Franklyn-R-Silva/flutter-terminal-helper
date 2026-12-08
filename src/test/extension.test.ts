// src/test/extension.test.ts
// Integration tests running inside a real VS Code instance: the extension
// activates and registers all of its contributed commands.

import * as assert from "assert";
import * as vscode from "vscode";

const EXTENSION_ID = "Franklyn-R-Silva.flutter-terminal-helper";

const CONTRIBUTED_COMMANDS = [
  "flutterHelper.defaultAction",
  "flutterHelper.runFromTree",
  "flutterHelper.pasteFromTree",
  "flutterHelper.copyCommand",
  "flutterHelper.refreshCommands",
  "flutterHelper.searchCommands",
  "flutterHelper.addFavorite",
  "flutterHelper.removeFavorite",
  "flutterHelper.clearRecent",
  "flutterHelper.openAiAgent",
  "flutterHelper.askAiToFix",
  "flutterHelper.hotReload",
  "flutterHelper.hotRestart",
];

suite("extension activation", () => {
  test("the extension is present and activates", async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(ext, `extension ${EXTENSION_ID} should be installed`);
    await ext.activate();
    assert.strictEqual(ext.isActive, true);
  });

  test("all contributed commands are registered", async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    await ext?.activate();
    const registered = await vscode.commands.getCommands(true);
    for (const command of CONTRIBUTED_COMMANDS) {
      assert.ok(
        registered.includes(command),
        `command ${command} should be registered`
      );
    }
  });

  test("refresh command runs without throwing", async () => {
    const ext = vscode.extensions.getExtension(EXTENSION_ID);
    await ext?.activate();
    await vscode.commands.executeCommand("flutterHelper.refreshCommands");
  });
});

/** Resolves with the first event that passes the filter, or undefined after `ms`. */
function next<T>(
  event: vscode.Event<T>,
  filter: (e: T) => boolean,
  ms = 15000
): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      sub.dispose();
      resolve(undefined);
    }, ms);
    const sub = event((e) => {
      if (filter(e)) {
        clearTimeout(timer);
        sub.dispose();
        resolve(e);
      }
    });
  });
}

suite("busy terminal guard", () => {
  test("never types into a running command, reuses the terminal after", async function () {
    this.timeout(60000);
    await vscode.extensions.getExtension(EXTENSION_ID)?.activate();
    // Terminals created by `paste` (compared as sets: other tests may leave terminals).
    const pasteCreates = async (text: string) => {
      const before = new Set(vscode.window.terminals);
      await vscode.commands.executeCommand("flutterHelper.pasteFromTree", text);
      return vscode.window.terminals.filter((t) => !before.has(t));
    };

    const flutter = vscode.window.createTerminal("Flutter");
    const shell =
      flutter.shellIntegration ??
      (
        await next(
          vscode.window.onDidChangeTerminalShellIntegration,
          (e) => e.terminal === flutter
        )
      )?.shellIntegration;
    if (!shell) {
      this.skip(); // No shell integration on this machine: the guard is off by design.
    }

    const ended = next(
      vscode.window.onDidEndTerminalShellExecution,
      (e) => e.terminal === flutter
    );
    const started = next(
      vscode.window.onDidStartTerminalShellExecution,
      (e) => e.terminal === flutter
    );
    shell.executeCommand("sleep 3");
    assert.ok(await started, "sleep should start");

    // Busy: the command must go to a new terminal.
    const created = await pasteCreates("echo busy");
    assert.strictEqual(created.length, 1, "a busy terminal must not be reused");

    // Finished: with the extra terminal gone, the original is reused.
    const closed = next(
      vscode.window.onDidCloseTerminal,
      (t) => t === created[0]
    );
    created[0].dispose();
    await closed;
    assert.ok(await ended, "sleep should finish");
    assert.strictEqual(
      (await pasteCreates("echo idle")).length,
      0,
      "an idle terminal must be reused"
    );
    flutter.dispose();
  });
});
