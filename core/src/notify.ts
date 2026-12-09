import { execFile } from 'node:child_process';

export type Notifier = (title: string, body: string) => void;

/** osascript arguments. The text is passed as argv, never put inside the script, so quotes can't break out. */
export function notifyArgs(title: string, body: string): string[] {
  return [
    '-e',
    'on run argv',
    '-e',
    'display notification (item 2 of argv) with title "maiy" subtitle (item 1 of argv)',
    '-e',
    'end run',
    '--', // everything after is text, even if it starts with a dash
    title.slice(0, 120),
    body.slice(0, 400),
  ];
}

/** A macOS notification. Failures are logged, never thrown. */
export const macNotifier: Notifier = (title, body) => {
  if (process.platform !== 'darwin') return;
  execFile('osascript', notifyArgs(title, body), { timeout: 10_000 }, (err) => {
    if (err) console.error('[maiy] notification failed:', err.message);
  });
};
