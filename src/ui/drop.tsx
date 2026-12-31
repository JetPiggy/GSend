import { useEffect, useRef, useState } from "react";
import { packFolderAsZip, type ZipEntryInput } from "../core/zip";

/**
 * The whole page takes a dropped file or folder, in both looks. There is no drop box
 * to aim at: a file or folder let go anywhere is taken (folders are packed instantly
 * as STORE-mode ZIP archives so every receiving platform opens them cleanly). Screens
 * with nothing to do with a file still refuse it (useDropGuard) rather than let the
 * browser open it, which would navigate away from a live session.
 */

const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;

/** How many mounted screens are taking files; the guard stands aside while any are. */
let takers = 0;

interface FsEntry {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  file?: (cb: (file: File) => void, err?: (e: unknown) => void) => void;
  createReader?: () => {
    readEntries: (cb: (entries: FsEntry[]) => void, err?: (e: unknown) => void) => void;
  };
}

async function readFileEntry(entry: FsEntry): Promise<File | null> {
  return new Promise((resolve) => {
    if (!entry.file) return resolve(null);
    entry.file(
      (file) => resolve(file),
      () => resolve(null),
    );
  });
}

async function walkDirectory(dir: FsEntry, prefix: string, out: ZipEntryInput[]): Promise<void> {
  if (!dir.createReader) return;
  const reader = dir.createReader();
  const readBatch = (): Promise<FsEntry[]> =>
    new Promise((resolve) => {
      reader.readEntries(
        (entries) => resolve(entries),
        () => resolve([]),
      );
    });

  while (true) {
    const batch = await readBatch();
    if (batch.length === 0) break;
    for (const child of batch) {
      const nextPath = prefix ? `${prefix}/${child.name}` : child.name;
      if (child.isFile) {
        const file = await readFileEntry(child);
        if (file) out.push({ path: nextPath, file });
      } else if (child.isDirectory) {
        await walkDirectory(child, nextPath, out);
      }
    }
  }
}

async function extractDroppedFiles(dt: DataTransfer | null): Promise<File[]> {
  if (!dt) return [];
  const items = [...(dt.items ?? [])];
  const entries = items
    .filter((item) => item.kind === "file")
    .map((item) =>
      typeof item.webkitGetAsEntry === "function"
        ? (item.webkitGetAsEntry() as unknown as FsEntry | null)
        : null,
    );

  const hasDirectory = entries.some((entry) => entry?.isDirectory);
  if (!hasDirectory) {
    return [...(dt.files ?? [])];
  }

  const result: File[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) continue;
    if (entry.isFile) {
      const file = await readFileEntry(entry);
      if (file) result.push(file);
    } else if (entry.isDirectory) {
      const nested: ZipEntryInput[] = [];
      await walkDirectory(entry, entry.name, nested);
      if (nested.length > 0) {
        result.push(await packFolderAsZip(entry.name, nested));
      }
    }
  }
  return result;
}

export function useWindowDrop(onFiles: (files: File[]) => void): boolean {
  const [over, setOver] = useState(false);
  const handler = useRef(onFiles);
  handler.current = onFiles;

  useEffect(() => {
    takers += 1;
    let timer = 0;
    const settle = () => {
      window.clearTimeout(timer);
      setOver(false);
    };

    const onOver = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setOver(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setOver(false), 250);
    };
    const onLeave = (event: DragEvent) => {
      if (event.relatedTarget === null) settle();
    };
    const onDrop = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      settle();
      void extractDroppedFiles(event.dataTransfer).then((files) => {
        if (files.length > 0) handler.current(files);
      });
    };

    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      takers -= 1;
      window.clearTimeout(timer);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  return over;
}

/**
 * Listens for Ctrl+V / Cmd+V pasted screenshots or files anywhere on the screen.
 * Leaves plain text pasting completely untouched for inputs and textareas.
 */
export function useWindowPaste(onFiles: (files: File[]) => void): void {
  const handler = useRef(onFiles);
  handler.current = onFiles;

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const data = event.clipboardData;
      if (!data) return;
      const files: File[] = [];
      for (const item of [...data.items]) {
        if (item.kind !== "file") continue;
        const raw = item.getAsFile();
        if (!raw) continue;
        // Screenshots often arrive named literally "image.png"; timestamp them so two
        // pasted screenshots in a row stay distinct.
        if (!raw.name || raw.name === "image.png") {
          const ext = raw.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
          const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, "");
          files.push(new File([raw], `paste-${stamp}.${ext}`, { type: raw.type || "image/png" }));
        } else {
          files.push(raw);
        }
      }
      if (files.length === 0) return;
      event.preventDefault();
      handler.current(files);
    };

    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);
}

/** Mounted once, at the top: a file dropped where nothing takes it is refused. */
export function useDropGuard(): void {
  useEffect(() => {
    const refuse = (event: DragEvent) => {
      if (takers > 0 || !carriesFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
    };
    window.addEventListener("dragover", refuse);
    window.addEventListener("drop", refuse);
    return () => {
      window.removeEventListener("dragover", refuse);
      window.removeEventListener("drop", refuse);
    };
  }, []);
}

/** What the page turns into while a file is held over it. */
export function DropOverlay({ label, note }: { label: string; note?: string }) {
  return (
    <div className="drop-overlay" aria-hidden="true">
      <img className="brand-only" src="/img/fly.webp" alt="" width={380} height={207} />
      <p>{label}</p>
      {note && <small>{note}</small>}
    </div>
  );
}
