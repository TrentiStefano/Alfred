/** Model processes are reached directly on the daemon host through literal loopback addresses. */
export function localServiceUrl(input: string, protocol: "http:" | "ws:", service: string): URL {
  const url = URL.parse(input);
  if (
    url === null ||
    url.protocol !== protocol ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    throw new Error(`${service} requires a loopback URL with the ${protocol} scheme.`);
  }
  return url;
}
