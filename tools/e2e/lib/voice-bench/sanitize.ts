// Strips identifying details from benchmark evidence before it is published in the public repo.

export interface HostIdentity {
  userName: string;
  machineName: string;
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

export function sanitizeEvidence(text: string, host: HostIdentity): string {
  const user = escape(host.userName);
  return text
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "<email>")
    .replace(/\bhf_[A-Za-z0-9]{16,}\b/g, "<token>")
    .replace(/\bGPU-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "<gpu-uuid>")
    .replace(/\b(?!127\.)(?:\d{1,3}\.){3}\d{1,3}\b/g, "<ip>")
    .replace(
      /\b(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}\b|\b(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?/gi,
      "<ip>",
    )
    .replace(new RegExp(String.raw`[A-Za-z]:\\Users\\${user}(?=\\|\b)`, "gi"), "<home>")
    .replace(new RegExp(String.raw`/mnt/[a-z]/Users/${user}(?=/|\b)`, "gi"), "<home>")
    .replace(new RegExp(String.raw`/home/${user}(?=/|\b)`, "gi"), "<home>")
    .replace(new RegExp(escape(host.machineName), "gi"), "<host>")
    .replace(new RegExp(String.raw`\b${user}\b`, "gi"), "<user>");
}
