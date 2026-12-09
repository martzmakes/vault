'use strict';
// Lambda@Edge origin-response handler (CommonJS; deployed from this
// directory by `lambda.Code.fromAsset` in lib/stack.ts).
//
// Lambda Function URLs rename WWW-Authenticate to
// x-amzn-remapped-www-authenticate on the way out. MCP clients discover the
// authorization server from that header on a 401, so restore it at the edge.
// This has to be Lambda@Edge on origin-response: CloudFront Functions are not
// invoked on viewer-response for status codes of 400 and above.
exports.handler = async (event) => {
  const response = event.Records[0].cf.response;
  const headers = response.headers;
  const remapped = headers['x-amzn-remapped-www-authenticate'];
  if (remapped && !headers['www-authenticate']) {
    headers['www-authenticate'] = [{ key: 'WWW-Authenticate', value: remapped[0].value }];
    delete headers['x-amzn-remapped-www-authenticate'];
  }
  return response;
};
