// Photos and files for the Chat composer, picked with the browser's own file input.
// On iPhone, "camera" opens the camera and "photos" the photo library; Safari hands photos over
// as JPEG. Photos are downscaled here, on the device, so uploads stay small.
// Read by lib/attachment_picker_web.dart.
(function () {
  "use strict";

  const ACCEPT = {
    camera: "image/*",
    photos: "image/*",
    files: ".txt,.md,.markdown,.csv,.json,.pdf,text/plain,text/markdown,text/csv,application/json,application/pdf",
  };

  function choose(source) {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ACCEPT[source] || "";
      if (source === "camera") input.setAttribute("capture", "environment");
      else input.multiple = true;
      input.style.display = "none";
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

  window.alfredAttach = {
    /** Opens a file's bytes in a new tab (the browser shows or downloads it by type). */
    open(name, type, data) {
      const url = URL.createObjectURL(new Blob([data], { type }));
      const tab = window.open(url, "_blank");
      if (!tab) {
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

    /** Resolves with `[{name, type, data}]`: empty when the person cancels. */
    async pick(source, maxPhotoSide) {
      const files = await choose(source);
      const out = [];
      for (const file of files) {
        const isPhoto = source !== "files" && file.type.startsWith("image/");
        out.push(await picked(isPhoto ? await downscale(file, maxPhotoSide) : file));
      }
      return out;
    },
  };
})();
