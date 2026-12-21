import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import {
  MAX_UPLOAD_FILES_PER_REQUEST,
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
} from '@l2y/shared';
import {
  normalizePastedFile,
  SAFE_PREVIEW_IMAGE_MIMES,
  type PendingFile,
} from './helpers.js';

export function useComposerFiles(busy: boolean, setHint: (hint: string) => void) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const [pendingFiles, setPendingFiles] = useState<PendingFile[]>([]);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    const urls = previewUrlsRef.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  function addFiles(incoming: File[]) {
    if (incoming.length === 0 || busy) return;
    setPendingFiles((prev) => {
      const next = [...prev];
      let currentTotal = prev.reduce((sum, item) => sum + item.file.size, 0);
      const warnings: string[] = [];

      for (let i = 0; i < incoming.length; i++) {
        const file = normalizePastedFile(incoming[i], i);
        if (next.length >= MAX_UPLOAD_FILES_PER_REQUEST) {
          warnings.push(`单次最多附加 ${MAX_UPLOAD_FILES_PER_REQUEST} 个文件`);
          break;
        }
        if (file.size > MAX_UPLOAD_FILE_BYTES) {
          warnings.push(`「${file.name}」超过 ${Math.round(MAX_UPLOAD_FILE_BYTES / (1024 * 1024))} MiB 限制`);
          continue;
        }
        if (currentTotal + file.size > MAX_UPLOAD_TOTAL_BYTES) {
          warnings.push(`附件总大小超过 ${Math.round(MAX_UPLOAD_TOTAL_BYTES / (1024 * 1024))} MiB 限制`);
          break;
        }
        currentTotal += file.size;
        const mime = file.type.toLowerCase();
        const previewUrl = SAFE_PREVIEW_IMAGE_MIMES.has(mime) ? URL.createObjectURL(file) : undefined;
        if (previewUrl) previewUrlsRef.current.add(previewUrl);
        next.push({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          file,
          previewUrl,
        });
      }

      setHint(warnings.length > 0 ? warnings[0] : '');
      return next;
    });
  }

  function removePendingFile(id: string) {
    setPendingFiles((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
        previewUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((item) => item.id !== id);
    });
  }

  function clearPendingFiles() {
    setPendingFiles((prev) => {
      for (const item of prev) {
        if (item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
          previewUrlsRef.current.delete(item.previewUrl);
        }
      }
      return [];
    });
  }

  function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (busy) return;
    const directFiles = Array.from(event.clipboardData.files ?? []);
    const itemFiles =
      directFiles.length > 0
        ? directFiles
        : Array.from(event.clipboardData.items ?? [])
            .filter((item) => item.kind === 'file')
            .map((item) => item.getAsFile())
            .filter((f): f is File => f !== null);
    if (itemFiles.length === 0) return;
    event.preventDefault();
    addFiles(itemFiles);
  }

  function handleDragEnter(event: DragEvent<HTMLFormElement>) {
    if (!Array.from(event.dataTransfer.types ?? []).includes('Files')) return;
    event.preventDefault();
    dragDepthRef.current++;
    setDragging(true);
  }

  function handleDragOver(event: DragEvent<HTMLFormElement>) {
    if (!Array.from(event.dataTransfer.types ?? []).includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }

  function handleDragLeave(event: DragEvent<HTMLFormElement>) {
    if (!Array.from(event.dataTransfer.types ?? []).includes('Files')) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragging(false);
    }
  }

  function handleDrop(event: DragEvent<HTMLFormElement>) {
    if (!Array.from(event.dataTransfer.types ?? []).includes('Files')) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    const dropped = Array.from(event.dataTransfer.files ?? []);
    if (dropped.length > 0) addFiles(dropped);
  }

  return {
    fileInputRef,
    pendingFiles,
    dragging,
    addFiles,
    removePendingFile,
    clearPendingFiles,
    handlePaste,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  };
}
