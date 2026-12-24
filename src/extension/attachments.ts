import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { automaticFile } from '../core/context/targetedContext';
import {
  decodeText,
  describeDocumentError,
  describeUnsupported,
  sniffFile,
  type TextEncodingName,
} from '../core/documents/detect';
import { DocumentReader } from '../core/documents/reader';
import { isNotebook, notebookText } from '../core/documents/notebook';
import { legacyText } from '../core/documents/text';
import { DOCUMENT_LIMITS, DocumentError, type DocumentResult } from '../core/documents/types';
import { imageId } from '../core/images/imageId';
import { IMAGE_LIMITS, imageInfo, type ImageInfo, type ImageMime } from '../core/images/images';
import { isProtectedPath } from '../core/permissions/policy';
import type {
  DirEntry,
  DocumentConverterPort,
  FileStat,
  ImageStorePort,
  Logger,
  WorkspaceRoot,
} from '../core/ports';
import { capabilityKey, resolveVision, type CapabilityStore } from '../core/providers/capabilities';
import type { ModelConfig } from '../core/providers/types';
import { workspaceGlob } from '../core/security/globs';
import { PathError, resolveAndVerify, type ResolvedPath } from '../core/security/paths';
import {
  messagesForModel,
  type ContextAttachment,
  type ImageAttachment,
  type Session,
} from '../core/sessions/model';
import { compareEntries, displayPath } from '../core/util/files';
import { attachmentLimits } from '../core/context/scaling';
import type {
  AttachmentView,
  DirectoryEntryView,
  DirectoryListingView,
  EditorContextView,
  FileSuggestionView,
} from '../shared/protocol';
import type { VscodeWorkspace } from './adapters/VscodeWorkspace';
import { excludesWorkspaceFile } from './workspaceFilePolicy';
import type { FileIndex } from './workspaceServices';

/** Larger files are refused rather than read into memory only to be truncated (see `attachmentLimits`). */
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
/** Converted documents kept for the send (and for files attached again), keyed by path and checked by size and mtime. */
const DOCUMENT_CACHE_SIZE = 16;
const TOO_MANY_IMAGES = `A message can carry up to ${IMAGE_LIMITS.maxPerMessage} images. Send these first, then attach more.`;
const tooLargeImage = (shown: string) =>
  `${shown} is larger than ${IMAGE_LIMITS.maxBytes / 1024 / 1024} MB. Send a smaller copy (a crop, or JPEG instead of PNG).`;
/** What the chip shows of an image. */
const imageView = (i: ImageInfo): NonNullable<AttachmentView['image']> => ({
  mime: i.mime,
  ...(i.width && i.height ? { width: i.width, height: i.height } : {}),
});
/** Entries sent per folder to the attach menu. */
const MAX_LISTING = 500;
/** Never shown in the attach menu: version-control internals and dependency folders. */
const BROWSE_HIDDEN = new Set(['.git', '.hg', '.svn', 'node_modules']);

/** The first bytes of a file, enough to tell text from binary without reading all of it. */
async function readHead(absolute: string, length = 8000): Promise<Uint8Array> {
  const handle = await fs.open(absolute, 'r');
  try {
    const buffer = new Uint8Array(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * A file for the next message. `format` marks a document (converted to Markdown when the message is sent);
 * `encoding` a text file that is not UTF-8. Plain UTF-8 text has neither.
 */
export type AttachedFile = AttachmentView & {
  absolute: string;
  encoding?: Exclude<TextEncodingName, 'utf-8'>;
  /** The bytes of a pasted image (it has no file to read at send time). */
  pasted?: Uint8Array;
};

/** Whether a file can be attached, from its size and first bytes. A document still has to be converted. */
type FileCheck =
  | { problem: string }
  | { problem?: undefined; kind: 'text'; encoding: TextEncodingName }
  | { problem?: undefined; kind: 'document'; container: 'pdf' | 'zip'; textFallback: boolean; stat: FileStat }
  | { problem?: undefined; kind: 'image'; mime: ImageMime; stat: FileStat };

/** What a checked file becomes in the message: text in some encoding, or a converted document. */
type FileContent =
  | { problem: string }
  | { problem?: undefined; encoding: TextEncodingName; document?: undefined; image?: undefined }
  | { problem?: undefined; encoding?: undefined; document: DocumentResult; image?: undefined }
  | { problem?: undefined; encoding?: undefined; document?: undefined; image: ImageInfo; data: Uint8Array };

/** The part of a chat surface the service works on: its files for the next message, and where its notices go. */
export interface AttachmentTarget {
  attachments: AttachedFile[];
  includeEditor: boolean;
  notice(level: 'info' | 'warning' | 'error', message: string): void;
}

/** The ports the service reads files, images and model capabilities through (the controller's own dependencies). */
export interface AttachmentDeps {
  workspace: VscodeWorkspace;
  logger: Logger;
  capabilities: CapabilityStore;
  fileIndex: FileIndex;
  documents: DocumentConverterPort;
  images: ImageStorePort;
}

/** What the service needs from the controller. */
export interface AttachmentHost {
  /** The text editor the user means by "the active file" (see SovranController.textEditor). */
  textEditor(): vscode.TextEditor | undefined;
  /** Why the active file must not be attached automatically, if it must not. */
  editorBlock(uri: vscode.Uri, rel: string): EditorContextView['blocked'];
  protectedPaths(): readonly string[];
  /** The known context window of the model the next request uses: larger windows take more of each file. */
  nextRunWindow(): number | undefined;
  /** The model chosen for the next request, to warn when it does not accept images. */
  chosenModel(): { providerId: string; model: ModelConfig } | undefined;
}

/**
 * Files, documents and images for the next message: checked when attached and again when sent, protected files
 * confirmed first, documents converted (and cached), images stored with the chat. Also the `@` suggestions and the
 * folders of the attach menu.
 */
export class AttachmentService {
  /** Document conversions for attachments and read_file, cached by file (see DOCUMENT_CACHE_SIZE). */
  private reader?: DocumentReader;

  constructor(
    private readonly deps: AttachmentDeps,
    private readonly host: AttachmentHost,
  ) {}

  /** The document reader shared with the agent's read_file, so a document attached and read is converted once. */
  get documents(): DocumentReader {
    return (this.reader ??= new DocumentReader(this.deps.documents, DOCUMENT_CACHE_SIZE));
  }

  /**
   * Attaches a workspace file named by the webview (`@` mention, attach menu) or picked in a dialog. False when the
   * path is not in the workspace (the target was told).
   */
  async attachWorkspacePath(target: AttachmentTarget, p: string): Promise<boolean> {
    let resolved;
    try {
      // Symlink-aware: a link inside the repository must not attach a file from outside it.
      resolved = await resolveAndVerify(p, this.deps.workspace);
    } catch (e) {
      target.notice('warning', e instanceof PathError ? e.message : `${p} is not inside the workspace.`);
      return false;
    }
    await this.add(target, resolved.absolute, resolved.relative);
    return true;
  }

  /** What the next message carries of the editor and the attached files, read and checked again now. */
  async collect(target: AttachmentTarget): Promise<ContextAttachment[]> {
    const out: ContextAttachment[] = [];
    // Models with a large window take more of each file; the request still fits everything to the budget.
    const { maxEditorFileChars, maxAttachmentChars } = attachmentLimits(this.host.nextRunWindow());
    const ed = this.host.textEditor();
    if (target.includeEditor && ed && ed.document.uri.scheme === 'file') {
      const rel = vscode.workspace.asRelativePath(
        ed.document.uri,
        (vscode.workspace.workspaceFolders?.length ?? 0) > 1,
      );
      // The lexical check drives the chip; the send-time check also follows symbolic links.
      const allowed =
        !this.host.editorBlock(ed.document.uri, rel) &&
        (await automaticFile(
          ed.document.uri.fsPath,
          this.deps.workspace,
          this.host.protectedPaths(),
          excludesWorkspaceFile,
        ));
      if (allowed) {
        const sel = ed.selection;
        if (!sel.isEmpty) {
          const text = ed.document.getText(sel);
          out.push({
            kind: 'selection',
            origin: 'editor',
            path: rel,
            startLine: sel.start.line + 1,
            endLine: sel.end.line + 1,
            content: text.slice(0, maxAttachmentChars),
            truncated: text.length > maxAttachmentChars || undefined,
          });
        } else {
          const text = ed.document.getText();
          out.push({
            kind: 'file',
            origin: 'editor',
            path: rel,
            content: text.slice(0, maxEditorFileChars),
            truncated: text.length > maxEditorFileChars || undefined,
          });
        }
      }
    }
    for (const a of target.attachments) {
      // Images travel apart from the text context (see collectImages).
      if (a.image) continue;
      if (out.some((o) => o.path === a.path && o.origin !== 'editor')) continue;
      try {
        let content: FileContent = { encoding: 'utf-8' };
        if (a.external || a.format || a.encoding) {
          // Re-verified at send time: a symbolic link must not smuggle a file from outside the workspace.
          if (!a.external) await resolveAndVerify(a.absolute, this.deps.workspace);
          // Picked from the computer, a document or text that is not UTF-8: it may have changed since it was attached,
          // so it is checked again (an unchanged document comes from the cache, not converted twice).
          const check = await this.checkFile(a.absolute, a.path);
          content = check.problem !== undefined ? check : await this.readChecked(a.absolute, a.path, check);
          if (content.problem !== undefined) {
            target.notice('warning', content.problem);
            continue;
          }
          if (content.image) {
            target.notice('warning', `${a.path} is now an image. Attach it again to send it as one.`);
            continue;
          }
        } else {
          await resolveAndVerify(a.absolute, this.deps.workspace);
        }
        if (content.document) {
          const { markdown, truncated, format, detail } = content.document;
          out.push({
            kind: 'file',
            path: a.path,
            content: markdown.slice(0, maxAttachmentChars),
            truncated: truncated || markdown.length > maxAttachmentChars || undefined,
            format,
            ...(detail ? { detail } : {}),
            ...(a.external ? { external: true } : {}),
          });
          continue;
        }
        // UTF-8 goes through the workspace, which prefers the unsaved text of an open editor.
        const encoding = content.encoding ?? 'utf-8';
        let text =
          encoding === 'utf-8'
            ? await this.deps.workspace.readFile(a.absolute)
            : decodeText(await fs.readFile(a.absolute), encoding);
        text = (await legacyText(text, a.absolute, this.deps.workspace)) ?? text;
        if (isNotebook(a.path)) text = notebookText(text)?.text ?? text;
        out.push({
          kind: 'file',
          path: a.path,
          content: text.slice(0, maxAttachmentChars),
          truncated: text.length > maxAttachmentChars || undefined,
          ...(a.external ? { external: true } : {}),
        });
      } catch (e) {
        target.notice('warning', `Could not attach ${a.path}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return out;
  }

  /** Quick pick of workspace files for the next message. Whether the user picked any. */
  async pickWorkspaceFiles(target: AttachmentTarget): Promise<boolean> {
    const uris = await vscode.workspace.findFiles('**/*', '{**/node_modules/**,**/.git/**}', 5000);
    const multi = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    const items = uris
      .map((u) => ({
        label: path.basename(u.fsPath),
        description: vscode.workspace.asRelativePath(u, multi),
        uri: u,
      }))
      .sort((a, b) => a.description.localeCompare(b.description));
    const picked = await vscode.window.showQuickPick(items, {
      canPickMany: true,
      matchOnDescription: true,
      placeHolder: 'Add files to the next message',
      title: 'Sovran: Add Files to Context',
    });
    if (!picked?.length) return false;
    for (const p of picked) await this.attachWorkspacePath(target, p.uri.fsPath);
    return true;
  }

  /**
   * "Upload from computer" in the attach menu. Files inside the workspace follow the usual rules; files outside it are
   * accepted only from this host-owned dialog, never from a path the webview sends, so the user picks every one of them.
   */
  async upload(target: AttachmentTarget): Promise<boolean> {
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: true,
      defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
      openLabel: 'Attach',
      title: 'Sovran: Attach Files to the Next Message',
    });
    if (!uris?.length) return false;
    for (const uri of uris) {
      if (uri.scheme !== 'file') {
        target.notice('warning', `${path.basename(uri.path)} is not a local file, so it cannot be attached.`);
        continue;
      }
      if (vscode.workspace.getWorkspaceFolder(uri)) {
        await this.attachWorkspacePath(target, uri.fsPath);
        continue;
      }
      await this.add(target, uri.fsPath, displayPath(uri.fsPath, os.homedir()), true);
    }
    return true;
  }

  /**
   * Whether a file can be attached (it exists, is not too large, and is text, a document Sovran converts or an image),
   * from its size and first bytes. The signature decides, not the extension.
   */
  private async checkFile(absolute: string, shown: string): Promise<FileCheck> {
    const stat = await this.deps.workspace.stat(absolute);
    if (stat?.type !== 'file') return { problem: `${shown} is not a file.` };
    const head = await readHead(absolute).catch(() => null);
    if (!head) return { problem: `${shown} could not be read.` };
    const sniffed = sniffFile(head);
    if (sniffed.kind === 'unsupported') return { problem: describeUnsupported(sniffed.family, shown) };
    if (sniffed.kind === 'image') {
      if (stat.size > IMAGE_LIMITS.maxBytes) return { problem: tooLargeImage(shown) };
      return { kind: 'image', mime: sniffed.mime, stat };
    }
    if (sniffed.kind === 'document') {
      if (stat.size <= DOCUMENT_LIMITS.maxFileBytes)
        return { kind: 'document', container: sniffed.container, textFallback: sniffed.textFallback, stat };
      if (!sniffed.textFallback)
        return {
          problem: `${shown} is larger than ${DOCUMENT_LIMITS.maxFileBytes / 1024 / 1024} MB. Attach a smaller excerpt of it.`,
        };
    }
    if (stat.size > MAX_ATTACHMENT_BYTES)
      return {
        problem: `${shown} is larger than 5 MB. Attach an excerpt, or ask Sovran to read the part you need.`,
      };
    return { kind: 'text', encoding: sniffed.kind === 'text' ? sniffed.encoding : 'utf-8' };
  }

  /**
   * What a checked file becomes in the message. Documents are converted (or taken from the cache). A file that only
   * looked like one (it is not a valid PDF or ZIP) and has no binary content is attached as text, as it was before
   * documents were supported; a valid document that cannot be read (no text, a password) is refused with the reason.
   */
  private async readChecked(
    absolute: string,
    shown: string,
    check: Exclude<FileCheck, { problem: string }>,
  ): Promise<FileContent> {
    if (check.kind === 'text') return { encoding: check.encoding };
    if (check.kind === 'image') {
      const data = new Uint8Array(await fs.readFile(absolute));
      const image = imageInfo(data);
      return image ? { image, data } : { problem: describeUnsupported('binary', shown) };
    }
    try {
      return { document: await this.convertDocument(absolute, check.stat) };
    } catch (e) {
      this.deps.logger.warn(`Could not convert ${shown}: ${e instanceof Error ? e.message : String(e)}`);
      const notADocument = e instanceof DocumentError && (e.code === 'corrupt' || e.code === 'unsupported');
      if (notADocument && check.textFallback && check.stat.size <= MAX_ATTACHMENT_BYTES)
        return { encoding: 'utf-8' };
      return { problem: describeDocumentError(e, shown, check.container === 'pdf' ? 'pdf' : undefined) };
    }
  }

  /** Converts a document in the worker, or returns the conversion of the same unchanged file. */
  private async convertDocument(absolute: string, stat: FileStat): Promise<DocumentResult> {
    return await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Sovran: Reading ${path.basename(absolute)}…` },
      () =>
        this.documents.read(
          absolute,
          stat,
          async () => new Uint8Array(await fs.readFile(absolute)),
          attachmentLimits(this.host.nextRunWindow()).maxAttachmentChars,
        ),
    );
  }

  /**
   * Adds a file to the next message after checking it. Protected files ask first, as they would when the agent reads
   * them, and before a document is converted, so nothing is read from one the user did not confirm.
   */
  private async add(target: AttachmentTarget, absolute: string, shown: string, external = false) {
    if (target.attachments.some((a) => a.absolute === absolute)) return;
    const check = await this.checkFile(absolute, shown);
    if (check.problem !== undefined) return target.notice('warning', check.problem);
    if (check.kind === 'image' && this.imageCount(target) >= IMAGE_LIMITS.maxPerMessage)
      return target.notice('warning', TOO_MANY_IMAGES);
    const label = path.basename(absolute);
    if (isProtectedPath(shown, this.host.protectedPaths())) {
      const choice = await vscode.window.showWarningMessage(
        `Attach ${label}?`,
        {
          modal: true,
          detail: `${shown} matches a protected-path pattern. Its contents are sent to the model with your next message.`,
        },
        'Attach',
      );
      if (choice !== 'Attach' || target.attachments.some((a) => a.absolute === absolute)) return;
    }
    const content = await this.readChecked(absolute, shown, check);
    if (content.problem !== undefined) return target.notice('warning', content.problem);
    if (target.attachments.some((a) => a.absolute === absolute)) return;
    target.attachments.push({
      id: randomUUID(),
      path: shown,
      label,
      absolute,
      ...(external ? { external: true } : {}),
      ...(content.document
        ? {
            format: content.document.format,
            ...(content.document.detail ? { detail: content.document.detail } : {}),
          }
        : {}),
      ...(content.encoding && content.encoding !== 'utf-8' ? { encoding: content.encoding } : {}),
      ...(content.image ? { image: imageView(content.image) } : {}),
    });
    if (content.image) this.warnIfImagesUnseen(target);
  }

  private imageCount(target: AttachmentTarget): number {
    return target.attachments.filter((a) => a.image).length;
  }

  /** Says so when the chat's model is known not to accept images, so the user is not surprised by its answer. */
  private warnIfImagesUnseen(target: AttachmentTarget) {
    const chosen = this.host.chosenModel();
    const model = chosen?.model;
    if (
      !chosen ||
      !model ||
      resolveVision(model.vision, this.deps.capabilities.get(capabilityKey(chosen.providerId, model.id)))
    )
      return;
    target.notice(
      'info',
      `${model.name ?? model.id} does not accept images: it will receive only the image's name. Choose a vision model to show it the image.`,
    );
  }

  /** An image pasted into the chat input (a screenshot): checked like a file, kept in memory until the message is sent. */
  /** Whether the image was attached (otherwise the target was told why not). */
  attachPasted(target: AttachmentTarget, base64: string): boolean {
    const data = new Uint8Array(Buffer.from(base64, 'base64'));
    const image = imageInfo(data);
    if (!image) {
      target.notice(
        'warning',
        'The pasted content is not an image Sovran can send. Paste a PNG, JPEG, WebP or GIF image.',
      );
      return false;
    }
    if (data.length > IMAGE_LIMITS.maxBytes) {
      target.notice('warning', tooLargeImage('The pasted image'));
      return false;
    }
    if (this.imageCount(target) >= IMAGE_LIMITS.maxPerMessage) {
      target.notice('warning', TOO_MANY_IMAGES);
      return false;
    }
    const id = imageId(data);
    // The same image pasted twice is attached once.
    if (target.attachments.some((a) => a.absolute === `pasted:${id}`)) return false;
    const name = `Pasted image ${target.attachments.filter((a) => a.pasted).length + 1}`;
    target.attachments.push({
      id: randomUUID(),
      path: name,
      label: name,
      absolute: `pasted:${id}`,
      pasted: data,
      image: { ...imageView(image), pasted: true },
    });
    this.warnIfImagesUnseen(target);
    return true;
  }

  /**
   * The images for the next message, stored in the chat's image store. Files are read again, and checked, at send
   * time (a file may have changed since it was attached); pasted images come from memory.
   */
  async collectImages(target: AttachmentTarget, sessionId: string): Promise<ImageAttachment[]> {
    const out: ImageAttachment[] = [];
    for (const a of target.attachments) {
      if (!a.image) continue;
      try {
        let data = a.pasted;
        if (!data) {
          if (!a.external) await resolveAndVerify(a.absolute, this.deps.workspace);
          const check = await this.checkFile(a.absolute, a.path);
          const content =
            check.problem !== undefined ? check : await this.readChecked(a.absolute, a.path, check);
          if (content.problem !== undefined || !content.image) {
            target.notice(
              'warning',
              content.problem ?? `${a.path} is no longer an image, so it was not attached.`,
            );
            continue;
          }
          data = content.data;
        }
        const info = imageInfo(data);
        if (!info) continue;
        const id = imageId(data);
        if (out.some((i) => i.id === id)) continue;
        await this.deps.images.save(sessionId, id, info.mime, data);
        out.push({
          id,
          name: a.path,
          source: a.pasted ? 'pasted' : a.external ? 'external' : 'workspace',
          mime: info.mime,
          bytes: data.length,
          ...(info.width && info.height ? { width: info.width, height: info.height } : {}),
        });
      } catch (e) {
        target.notice('warning', `Could not attach ${a.path}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return out;
  }

  /**
   * Data URLs of the images the model will receive in this chat, read from the image store. Nothing is loaded for a
   * model known not to accept images; an image that is gone is sent as its name only.
   */
  async imageUrls(session: Session, model: ModelConfig, providerId: string): Promise<Map<string, string>> {
    const urls = new Map<string, string>();
    if (!resolveVision(model.vision, this.deps.capabilities.get(capabilityKey(providerId, model.id))))
      return urls;
    for (const m of messagesForModel(session)) {
      if (m.role !== 'user') continue;
      for (const img of m.images ?? []) {
        if (urls.has(img.id)) continue;
        const data = await this.deps.images.load(session.id, img.id, img.mime).catch(() => undefined);
        if (data) urls.set(img.id, `data:${img.mime};base64,${Buffer.from(data).toString('base64')}`);
      }
    }
    return urls;
  }

  /** `@` and attach-menu suggestions. Before anything is typed, the active editor and the open tabs come first. */
  async suggest(query: string): Promise<FileSuggestionView[]> {
    if (query.trim()) return this.deps.fileIndex.suggest(query);
    const multi = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
    const active = this.host.textEditor()?.document.uri;
    const activeAbs = active?.scheme === 'file' ? active.fsPath : undefined;
    const activeRel = activeAbs ? vscode.workspace.asRelativePath(activeAbs, multi) : undefined;
    // Open files outside the workspace and protected files are never suggested.
    const preferred = [...new Set([...(activeAbs ? [activeAbs] : []), ...this.deps.workspace.openEditors()])]
      .filter((abs) => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(abs)))
      .map((abs) => vscode.workspace.asRelativePath(abs, multi))
      .filter((rel) => !isProtectedPath(rel, this.host.protectedPaths()));
    const open = new Set(preferred);
    const items = await this.deps.fileIndex.suggest('', 20, preferred);
    return items.map((i) =>
      open.has(i.path) ? { ...i, hint: i.path === activeRel ? 'active' : 'open' } : i,
    );
  }

  /** One folder of the workspace for the attach menu, confined to the workspace like every other path. */
  async listDirectory(requested: string): Promise<DirectoryListingView> {
    const reply = (listing: DirectoryListingView) => listing;
    const roots = this.deps.workspace.roots();
    const dir = requested
      .trim()
      .replace(/^\.\/?$/, '')
      .replace(/\/+$/, '');
    if (!roots.length) return reply({ path: '', entries: [], error: 'Open a folder to browse its files.' });
    if (!dir && roots.length > 1) {
      return reply({
        path: '',
        entries: roots.map((r) => ({ name: r.name, path: r.name, type: 'directory' as const })),
      });
    }
    let resolved: ResolvedPath;
    try {
      resolved = await resolveAndVerify(dir || '.', this.deps.workspace);
    } catch (e) {
      return reply({
        path: dir,
        entries: [],
        error: e instanceof PathError ? e.message : `${dir} is not inside the workspace.`,
      });
    }
    let raw: DirEntry[];
    try {
      raw = await this.deps.workspace.readDirectory(resolved.absolute);
    } catch {
      return reply({ path: dir, entries: [], error: `${dir || 'The workspace folder'} could not be read.` });
    }
    // '.' is the root of a single-folder workspace; multi-root paths always start with the folder name.
    const base = resolved.relative === '.' ? '' : resolved.relative;
    const excluded = this.filesExclude(resolved.root);
    const protectedPaths = this.host.protectedPaths();
    const entries: DirectoryEntryView[] = [];
    for (const e of raw) {
      if ((e.type !== 'file' && e.type !== 'directory') || BROWSE_HIDDEN.has(e.name)) continue;
      const inRoot = path
        .relative(resolved.root.path, path.join(resolved.absolute, e.name))
        .split(path.sep)
        .join('/');
      if (excluded(inRoot)) continue;
      const p = base ? `${base}/${e.name}` : e.name;
      entries.push({
        name: e.name,
        path: p,
        type: e.type,
        ...(e.type === 'file' && isProtectedPath(p, protectedPaths) ? { protected: true } : {}),
      });
    }
    entries.sort(compareEntries);
    return reply({
      path: base,
      entries: entries.slice(0, MAX_LISTING),
      ...(entries.length > MAX_LISTING ? { truncated: true } : {}),
    });
  }

  /** The user's `files.exclude` patterns (those set to true) for one workspace folder, as the Explorer applies them. */
  private filesExclude(root: WorkspaceRoot): (pathInRoot: string) => boolean {
    const config =
      vscode.workspace
        .getConfiguration('files', vscode.Uri.file(root.path))
        .get<Record<string, unknown>>('exclude') ?? {};
    const globs = Object.entries(config)
      .filter(([, on]) => on === true)
      .map(([glob]) => glob);
    if (!globs.length) return () => false;
    const isMatch = workspaceGlob(globs);
    return (p) => isMatch(p);
  }
}
