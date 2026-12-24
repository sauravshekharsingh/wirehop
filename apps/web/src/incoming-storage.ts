import type { FileSink } from '@wirehop/web-core';

/**
 * Where received files are kept until the user saves them.
 *
 * Preferred: the browser's private file system for this site, written as a stream so a file
 * never has to fit in memory. Fallback, where the browser lacks that: memory, with a much
 * lower size cap. Either way a file appears to the user only after its size and hash checked
 * out, and partial files are deleted.
 */

export interface ReceivedFile {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  blob(): Promise<Blob>;
  remove(): Promise<void>;
}

const DIRECTORY = 'incoming';
/** No single received file may be larger than this, whatever space is free. */
export const MAX_DISK_FILE_BYTES = 4 * 1024 * 1024 * 1024;
/** Space left alone for the browser and the rest of the page. */
const DISK_RESERVE_BYTES = 64 * 1024 * 1024;
/** All files held in memory together, when there is no file system to stream to. */
export const MAX_MEMORY_BYTES = 256 * 1024 * 1024;

type NewFile = { readonly id: string; readonly name: string; readonly size: number };

export class IncomingStorage {
  private readonly directory: FileSystemDirectoryHandle | undefined;
  private memoryInUse = 0;

  private constructor(directory: FileSystemDirectoryHandle | undefined) {
    this.directory = directory;
  }

  /** Opens storage and deletes whatever an earlier page load left behind. */
  static async open(): Promise<IncomingStorage> {
    try {
      const root = await navigator.storage.getDirectory();
      const directory = await root.getDirectoryHandle(DIRECTORY, { create: true });
      const probe = await directory.getFileHandle('probe', { create: true });
      if (typeof probe.createWritable !== 'function') return new IncomingStorage(undefined);
      const names: string[] = [];
      for await (const name of directory.keys()) names.push(name);
      for (const name of names) await directory.removeEntry(name).catch(() => undefined);
      return new IncomingStorage(directory);
    } catch {
      return new IncomingStorage(undefined);
    }
  }

  get kind(): 'disk' | 'memory' {
    return this.directory === undefined ? 'memory' : 'disk';
  }

  /** The largest file that can be taken right now. */
  async maxBytes(): Promise<number> {
    if (this.directory === undefined) return Math.max(0, MAX_MEMORY_BYTES - this.memoryInUse);
    const { quota, usage } = await navigator.storage.estimate();
    if (quota === undefined) return 0;
    const free = quota - (usage ?? 0) - DISK_RESERVE_BYTES;
    return Math.max(0, Math.min(MAX_DISK_FILE_BYTES, free));
  }

  /** `onStored` is called once the engine has verified the file and the sink has closed. */
  async createSink(file: NewFile, onStored: (received: ReceivedFile) => void): Promise<FileSink> {
    return this.directory === undefined
      ? this.memorySink(file, onStored)
      : diskSink(this.directory, file, onStored);
  }

  private memorySink(file: NewFile, onStored: (received: ReceivedFile) => void): FileSink {
    if (file.size > MAX_MEMORY_BYTES - this.memoryInUse) throw new Error('not enough memory');
    // Reserved up front so two files cannot both claim the same room.
    this.memoryInUse += file.size;
    let parts: Uint8Array<ArrayBuffer>[] = [];
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      parts = [];
      this.memoryInUse -= file.size;
    };
    let written = 0;
    return {
      write: (bytes) => {
        written += bytes.byteLength;
        if (written > file.size) return Promise.reject(new Error('more bytes than offered'));
        parts.push(bytes.slice());
        return Promise.resolve();
      },
      finish: () => {
        const blob = new Blob(parts);
        parts = [];
        onStored({
          ...file,
          blob: () => Promise.resolve(blob),
          remove: () => {
            release();
            return Promise.resolve();
          },
        });
        return Promise.resolve();
      },
      abort: () => {
        release();
        return Promise.resolve();
      },
    };
  }
}

async function diskSink(
  directory: FileSystemDirectoryHandle,
  file: NewFile,
  onStored: (received: ReceivedFile) => void,
): Promise<FileSink> {
  // The name on disk is made here, never anything the other device chose. The transfer id
  // comes from the sender, who could repeat one to replace or delete a file it sent before.
  const entry = `${crypto.randomUUID()}.part`;
  const handle = await directory.getFileHandle(entry, { create: true });
  const writable = await handle.createWritable();
  const remove = (): Promise<void> => directory.removeEntry(entry).catch(() => undefined);
  return {
    write: (bytes) => writable.write(bytes as Uint8Array<ArrayBuffer>),
    finish: async () => {
      await writable.close();
      onStored({ ...file, blob: () => handle.getFile(), remove });
    },
    abort: async () => {
      await writable.abort().catch(() => undefined);
      await remove();
    },
  };
}
