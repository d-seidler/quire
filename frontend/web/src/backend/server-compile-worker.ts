// Reuse the web compiler and authenticate its hosted font and package requests.
import "../compile/worker";

const compileMessage = self.onmessage!;
const fetchAsset = self.fetch.bind(self);

self.onmessage = ({ data }: MessageEvent<{ apiBase: string; token: string }>) => {
  const api = new URL(data.apiBase);
  const basePath = api.pathname.replace(/\/$/, "");
  self.fetch = (input, init) => {
    if (typeof input === "string") {
      // Font listings use a root-relative API path, including behind a reverse proxy.
      const url = input.startsWith("/api/v1/fonts/")
        ? new URL(`${basePath}${input.slice("/api/v1".length)}`, api)
        : new URL(input, api);
      if (url.origin === api.origin && (
        url.pathname === `${basePath}/fonts` ||
        url.pathname.startsWith(`${basePath}/fonts/`) ||
        url.pathname.startsWith(`${basePath}/packages/`)
      )) {
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${data.token}`);
        return fetchAsset(url, { ...init, headers, credentials: "omit" });
      }
    }
    return fetchAsset(input, init);
  };
  self.onmessage = compileMessage;
};
