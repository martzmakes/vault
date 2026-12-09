// CloudFront Function (JS runtime 2.0; viewer-request) for the static web
// app behaviors (defaultBehavior and "/app/*" in lib/stack.ts). Rewrites the
// landing root to the landing page's index.html, "/docs" and "/docs/" to the
// docs page's index.html, and every "/app/" route that isn't a real static
// file (a hashed asset under "/app/assets/", or one of the app's fixed
// top-level files) to the SPA shell's index.html, so a hard refresh or a
// direct/shared deep link into the client-side router (e.g.
// "/app/note/Projects/Foo.md", "/app/callback") boots the app instead of
// 404ing against the bucket. Loaded via cloudfront.FunctionCode.fromFile in
// lib/stack.ts, so this file must stay plain ES5-safe JS with a single
// top-level `handler` function -- no imports/exports, no `export` keyword.
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri === "/") {
    request.uri = "/index.html";
  } else if (uri === "/docs" || uri === "/docs/") {
    request.uri = "/docs/index.html";
  } else if (
    uri === "/app" ||
    (uri.indexOf("/app/") === 0 &&
      uri.indexOf("/app/assets/") !== 0 &&
      uri !== "/app/index.html" &&
      uri !== "/app/oauth-client.json" &&
      uri !== "/app/favicon.svg" &&
      uri !== "/app/vault-mark.svg")
  ) {
    request.uri = "/app/index.html";
  }
  return request;
}
