import "../../web/src/backend/server-compile-worker";

const initialize = self.onmessage!;
self.onmessage = event => {
  initialize.call(self, event);
  const apiBase = String(event.data.apiBase);
  const fetchAsset = self.fetch;
  self.fetch = async (input, init) => {
    const response = await fetchAsset(input, init);
    if (response.status === 401 && response.url.startsWith(`${apiBase}/`)) {
      self.postMessage({ type: "accessTokenRejected" });
    }
    return response;
  };
};
