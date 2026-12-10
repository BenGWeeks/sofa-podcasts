/** The OPML files in this app's import folder. Nothing outside it can be named or linked to. */
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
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
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new OpmlFileError(404, 'That file can’t be read');
    if (stat.size > MAX_OPML_BYTES) throw new OpmlFileError(413, 'That file is too big to be a list of shows');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}
