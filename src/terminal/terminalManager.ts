// src/terminal/terminalManager.ts
// =======================================
// Manages the terminal used by the extension.
// Reuses a dedicated terminal (by name) when possible and respects the
// user settings (flutterHelper.*). Before sending, it may prompt for a
// trailing argument and rewrite `flutter`/`dart` to run under FVM. All
// operations are fault tolerant: failures are reported to the caller.
// With shell integration (VS Code ≥1.93) it also follows what is running in
// each terminal: busy terminals are never typed into, running `flutter run`
// sessions can be hot reloaded, and failures in the dedicated terminal are
// reported (with their output) so they can be handed to an AI agent.
// =======================================

import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";

export type FvmMode = "auto" | "on" | "off";

interface HelperConfig {
  terminalName: string;
  reuseTerminal: boolean;
  clickAction: "paste" | "run";
  useFvm: FvmMode;
  promptForArguments: boolean;
}

function getConfig(): HelperConfig {
  const cfg = vscode.workspace.getConfiguration("flutterHelper");
  return {
    terminalName: cfg.get<string>("terminalName", "Flutter") || "Flutter",
    reuseTerminal: cfg.get<boolean>("reuseTerminal", true),
    clickAction: cfg.get<"paste" | "run">("clickAction", "paste"),
    useFvm: cfg.get<FvmMode>("useFvm", "auto"),
    promptForArguments: cfg.get<boolean>("promptForArguments", true),
  };
}

/**
 * A command "needs an argument" when it ends with whitespace, `:` or `=` — the
 * catalog convention for entries the user must complete (`flutter pub add `,
 * `get create page:`).
 */
export function needsArgument(command: string): boolean {
  return command.trim().length > 0 && /[\s:=]$/.test(command);
}

/** Completes the command with the typed value; an empty value sends it bare. */
export function withArgument(command: string, value: string): string {
  const v = value.trim();
  return v ? command + v : command.trimEnd();
}

/**
 * Rewrites leading `flutter`/`dart` tokens (including after `&&`, `;`, `|`) to
 * run under FVM. Other tools (supabase, firebase, melos, get…) are untouched.
 * Pure so it can be unit-tested without the VS Code API.
 */
export function applyFvm(
  command: string,
  mode: FvmMode,
  isFvmProject: boolean
): string {
  const enabled = mode === "on" || (mode === "auto" && isFvmProject);
  if (!enabled) {
    return command;
  }
  return command.replace(
    /(^|&&|;|\|)(\s*)(flutter|dart)(\s|$)/g,
    (_m, boundary, pre, tool, post) => `${boundary}${pre}fvm ${tool}${post}`
  );
}

/** True when any open workspace folder looks like an FVM project. */
function isFvmProject(): boolean {
  const folders = vscode.workspace.workspaceFolders ?? [];
  return folders.some((f) => {
    const root = f.uri.fsPath;
    return (
      fs.existsSync(path.join(root, ".fvmrc")) ||
      fs.existsSync(path.join(root, ".fvm"))
    );
  });
}

/** The command as it will run here: under FVM when the settings/project say so. */
export function withFvm(command: string): string {
  return applyFvm(command, getConfig().useFvm, isFvmProject());
}

/** A terminal is usable only while it has not exited (user may have closed it). */
export function isAlive(
  terminal: vscode.Terminal | undefined
): terminal is vscode.Terminal {
  return !!terminal && terminal.exitStatus === undefined;
}

/**
 * Returns a terminal to use. Reuses the dedicated terminal (by the configured
 * name) or the active one, skipping any that the user has already closed;
 * only creates a new terminal when needed.
 */
function resolveTerminal(): vscode.Terminal {
  const { terminalName, reuseTerminal } = getConfig();
  // Never type into a running command: `flutter run` reads single keys
  // (r reloads, d detaches, q quits), an AI agent would get a stray prompt.
  const idle = (t: vscode.Terminal | undefined): t is vscode.Terminal =>
    isAlive(t) && !running.has(t);

  if (reuseTerminal) {
    const existing = vscode.window.terminals.find(
      (t) => t.name === terminalName && idle(t)
    );
    return existing ?? vscode.window.createTerminal(terminalName);
  }

  const active = vscode.window.activeTerminal;
  return idle(active) ? active : vscode.window.createTerminal(terminalName);
}

/**
 * Sends a command to the terminal. `execute` controls whether the command is
 * run (Enter) or just pasted for review. May prompt for an argument first.
 * Returns false on failure or when the user cancels the argument prompt.
 */
export async function sendToTerminal(
  command: string,
  execute: boolean
): Promise<boolean> {
  let text = (command ?? "").toString();
  if (text.trim().length === 0) {
    return false;
  }

  const { promptForArguments } = getConfig();

  if (promptForArguments && needsArgument(text)) {
    const value = await vscode.window.showInputBox({
      prompt: vscode.l10n.t("Value for: {0}", text.trimEnd()),
      placeHolder: vscode.l10n.t("Type an argument (leave empty to skip)"),
    });
    if (value === undefined) {
      return false; // cancelled
    }
    text = withArgument(text, value);
  }

  text = withFvm(text);

  try {
    const terminal = resolveTerminal();
    terminal.show(true);
    // The second argument (addNewLine) decides whether the command is executed.
    terminal.sendText(text, execute);
    return true;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    vscode.window.showErrorMessage(
      vscode.l10n.t("Could not send the command to the terminal: {0}", detail)
    );
    return false;
  }
}

/** Applies the user's configured default action (paste or run). */
export async function runDefaultAction(command: string): Promise<boolean> {
  const { clickAction } = getConfig();
  return sendToTerminal(command, clickAction === "run");
}

// ---------------------------------------------------------------------------
// Shell integration tracking (VS Code ≥1.93). Without shell integration (shell
// not supported or disabled) none of these events fire and the extension
// behaves as before: no busy guard, no hot reload targets, no failure reports.
// ---------------------------------------------------------------------------

/** The command currently running in each terminal. */
const running = new Map<vscode.Terminal, vscode.TerminalShellExecution>();
const MAX_OUTPUT = 64 * 1024;

/** A command that exited with an error in the dedicated terminal. */
export interface FailedRun {
  command: string;
  exitCode: number;
  cwd?: string;
  /** Raw terminal output (escape codes included), read when needed. */
  output(): string;
}

/** The command line running in the terminal, if shell integration knows it. */
export function runningCommand(terminal: vscode.Terminal): string | undefined {
  return running.get(terminal)?.commandLine.value;
}

/** True for a command line that starts a Flutter app session that can hot reload. */
export function isFlutterAppCommand(commandLine: string): boolean {
  return (
    /(^|[\s;&|])flutter\s+(run|attach)\b/.test(commandLine) &&
    !/\s--(release|profile)\b/.test(commandLine)
  );
}

function runningApps(): vscode.Terminal[] {
  return [...running]
    .filter(([, e]) => isFlutterAppCommand(e.commandLine.value))
    .map(([t]) => t);
}

/** Sends a `flutter run` key (`r` hot reload, `R` hot restart) to every running app. */
export function sendToRunningApps(key: string): number {
  const apps = runningApps();
  apps.forEach((t) => t.sendText(key, false));
  return apps.length;
}

/**
 * Follows shell executions; reports non-zero exits in the dedicated terminal.
 * shortcut: only sees commands started after activation (the extension loads on first use), add onStartupFinished if users miss it.
 */
export function trackTerminals(
  context: vscode.ExtensionContext,
  onFailure: (run: FailedRun) => void
): void {
  const outputs = new WeakMap<
    vscode.TerminalShellExecution,
    { text: string }
  >();
  const isDedicated = (t: vscode.Terminal) =>
    t.name === getConfig().terminalName;
  const syncContext = () =>
    void vscode.commands.executeCommand(
      "setContext",
      "flutterHelper.appRunning",
      runningApps().length > 0
    );

  // read() must start synchronously in the start event or output is lost.
  const capture = async (execution: vscode.TerminalShellExecution) => {
    const buffer = { text: "" };
    outputs.set(execution, buffer);
    try {
      for await (const chunk of execution.read()) {
        buffer.text += chunk;
        // Trim in batches: slicing on every chunk is O(n²) on chatty `flutter run` logs.
        if (buffer.text.length > 2 * MAX_OUTPUT) {
          buffer.text = buffer.text.slice(-MAX_OUTPUT);
        }
      }
    } catch {
      // Best effort: a report without output is still useful.
    }
  };

  context.subscriptions.push(
    vscode.window.onDidStartTerminalShellExecution(
      ({ terminal, execution }) => {
        running.set(terminal, execution);
        if (isDedicated(terminal)) {
          void capture(execution);
        }
        syncContext();
      }
    ),
    vscode.window.onDidEndTerminalShellExecution(
      ({ terminal, execution, exitCode }) => {
        if (running.get(terminal) === execution) {
          running.delete(terminal);
        }
        syncContext();
        // undefined = Ctrl+C / unknown, 130 = SIGINT: the user stopped it.
        if (
          isDedicated(terminal) &&
          exitCode !== undefined &&
          exitCode !== 0 &&
          exitCode !== 130
        ) {
          onFailure({
            command: execution.commandLine.value,
            exitCode,
            cwd: execution.cwd?.fsPath,
            output: () => outputs.get(execution)?.text ?? "",
          });
        }
      }
    ),
    vscode.window.onDidCloseTerminal((t) => {
      running.delete(t);
      syncContext();
    })
  );
}
