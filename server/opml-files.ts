/** The OPML files in this app's import folder. Nothing outside it can be named or linked to. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';

export const MAX_OPML_BYTES = 5 * 1024 * 1024;
const NAME = /^[A-Za-z0-9 _.-]{1,100}\.(opml|xml)$/;

/** Why a file was not read, in words for the screen, with the HTTP status for it. */
export class OpmlFileError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Ordinary files only: not folders, links or pipes. */
export function listOpmlFiles(folder: string): string[] {
  try { return readdirSync(folder).filter((name) => NAME.test(name) && lstatSync(join(folder, name)).isFile()); } catch { return []; } // no folder yet
}

/** The cap is on what is read, not on the size the file had a moment ago: it may still be growing. */
export function readAtMost(fd: number, max: number): Buffer {
  const buffer = Buffer.allocUnsafe(max + 1);
  let size = 0;
  for (let read = 1; read > 0 && size <= max; size += read) read = readSync(fd, buffer, size, max + 1 - size, null);
  if (size > max) throw new OpmlFileError(413, 'That file is too big to be a list of shows');
  return buffer.subarray(0, size);
}

export function readOpmlFile(folder: string, name: string): string {
  if (!NAME.test(name)) throw new OpmlFileError(400, 'Bad file name');
  let fd: number;
  try {
    // Never through a link, and never waiting on a pipe. What is open is then what is checked.
    fd = openSync(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    // The reason without the path, which is nobody's business in a log.
    const code = (e as NodeJS.ErrnoException).code;
    throw new OpmlFileError(404, code === 'EACCES' ? 'That file can’t be read' : 'That file isn’t in the import folder any more');
  }
  try {
    if (!fstatSync(fd).isFile()) throw new OpmlFileError(404, 'That file can’t be read');
    return readAtMost(fd, MAX_OPML_BYTES).toString('utf8');
  } finally {
    closeSync(fd);
  }
}
