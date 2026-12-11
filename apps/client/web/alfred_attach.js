// Photos and files for the Chat composer, picked with the browser's own file input.
// On iPhone, "camera" opens the camera and "photos" the photo library; Safari hands photos over
// as JPEG. Photos are downscaled here, on the device, so uploads stay small.
// Read by lib/attachment_picker_web.dart.
(function () {
  "use strict";

  const ACCEPT = {
    camera: "image/*",
    photos: "image/*",
    files:
      ".txt,.md,.markdown,.csv,.json,.pdf,text/plain,text/markdown,text/csv,application/json,application/pdf",
  };

  // Safari grows its own picker menu from the input on the page, so the input sits, invisible,
  // over the "+" button (`anchor`: left, top, width, height); without one it would start mid-screen.
  function place(input, anchor) {
    const [left, top, width, height] = anchor || [0, 0, 1, 1];
    Object.assign(input.style, {
      position: "fixed",
      left: left + "px",
      top: top + "px",
      width: width + "px",
      height: height + "px",
      opacity: "0",
      pointerEvents: "none",
    });
  }

  function choose(source, anchor) {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ACCEPT[source] || "";
      if (source === "camera") input.setAttribute("capture", "environment");
      else input.multiple = true;
      place(input, anchor);
      let settled = false;
      const done = (files) => {
        if (settled) return;
        settled = true;
        input.remove();
        resolve(files);
      };
      input.addEventListener("change", () => done(Array.from(input.files || [])));
      input.addEventListener("cancel", () => done([]));
      document.body.appendChild(input);
      input.click();
    });
  }

  function jpegName(name) {
    const dot = name.lastIndexOf(".");
    return (dot > 0 ? name.slice(0, dot) : name || "photo") + ".jpg";
  }

  /** The photo at most `maxSide` pixels on its long side, as JPEG; the file as it is if it can't be decoded. */
  async function downscale(file, maxSide) {
    let bitmap;
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch (_) {
      return file;
    }
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d").drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    if (!blob) return file;
    return new File([blob], jpegName(file.name), { type: "image/jpeg" });
  }

  async function picked(file) {
    return { name: file.name, type: file.type, data: new Uint8Array(await file.arrayBuffer()) };
  }

  /** Media types a new tab may show, and the type it is shown as. */
  const SHOWN_TYPES = {
    "application/pdf": "application/pdf",
    "image/jpeg": "image/jpeg",
    "image/png": "image/png",
    "image/gif": "image/gif",
    "image/webp": "image/webp",
    "text/plain": "text/plain;charset=utf-8",
    "text/markdown": "text/plain;charset=utf-8",
    "text/csv": "text/plain;charset=utf-8",
    "application/json": "text/plain;charset=utf-8",
  };

  const EXTENSION_TYPES = {
    txt: "text/plain",
    md: "text/markdown",
    markdown: "text/markdown",
    csv: "text/csv",
    json: "application/json",
    pdf: "application/pdf",
  };

  /** The file with a media type, taken from its extension when the browser gave none. */
  function typed(file) {
    if (file.type) return file;
    const dot = file.name.lastIndexOf(".");
    const type = dot > 0 ? EXTENSION_TYPES[file.name.slice(dot + 1).toLowerCase()] : undefined;
    return type ? new File([file], file.name, { type }) : file;
  }

  async function prepare(files, maxPhotoSide) {
    const out = [];
    for (const original of files) {
      const file = typed(original);
      out.push(
        await picked(file.type.startsWith("image/") ? await downscale(file, maxPhotoSide) : file),
      );
    }
    return out;
  }

  function carriesFiles(event) {
    return Array.from((event.dataTransfer && event.dataTransfer.types) || []).includes("Files");
  }

  window.alfredAttach = {
    /** Opens a file's bytes in a new tab (the browser shows or downloads it by type). */
    open(name, type, data) {
      // A blob URL runs with Alfred's own origin, so only types that can't run script are shown;
      // anything else is downloaded as raw bytes.
      const shown = SHOWN_TYPES[type];
      const url = URL.createObjectURL(
        new Blob([data], { type: shown || "application/octet-stream" }),
      );
      const tab = shown ? window.open(url, "_blank") : null;
      if (tab) tab.opener = null;
      else {
        // Pop-up blocked: fall back to a download.
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        document.body.appendChild(link);
        link.click();
        link.remove();
      }
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    },

    /**
     * Delivers files dropped on the window and images or files pasted into it, until the returned
     * function is called. `onFiles` gets `[{name, type, data}]`; `onHover` gets whether a drag is over the window.
     */
    listen(onFiles, onHover, maxPhotoSide) {
      let depth = 0;
      const deliver = async (files) => {
        if (files.length > 0) onFiles(await prepare(files, maxPhotoSide));
      };
      const onDragEnter = (event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        depth += 1;
        onHover(true);
      };
      const onDragOver = (event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      };
      const onDragLeave = (event) => {
        if (!carriesFiles(event)) return;
        depth = Math.max(0, depth - 1);
        if (depth === 0) onHover(false);
      };
      const onDrop = (event) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        depth = 0;
        onHover(false);
        void deliver(Array.from(event.dataTransfer.files || []));
      };
      const onPaste = (event) => {
        const files = Array.from((event.clipboardData && event.clipboardData.files) || []);
        if (files.length === 0) return;
        event.preventDefault();
        void deliver(files);
      };
      document.addEventListener("dragenter", onDragEnter);
      document.addEventListener("dragover", onDragOver);
      document.addEventListener("dragleave", onDragLeave);
      document.addEventListener("drop", onDrop);
      document.addEventListener("paste", onPaste);
      return () => {
        document.removeEventListener("dragenter", onDragEnter);
        document.removeEventListener("dragover", onDragOver);
        document.removeEventListener("dragleave", onDragLeave);
        document.removeEventListener("drop", onDrop);
        document.removeEventListener("paste", onPaste);
        onHover(false);
      };
    },

    /** `anchor`: where the "+" button is. Resolves with `[{name, type, data}]`: empty when the person cancels. */
    async pick(source, maxPhotoSide, anchor) {
      const files = await choose(source, anchor);
      const out = [];
      for (const file of files) {
        const isPhoto = source !== "files" && file.type.startsWith("image/");
        out.push(await picked(isPhoto ? await downscale(file, maxPhotoSide) : file));
      }
      return out;
    },
  };
})();
