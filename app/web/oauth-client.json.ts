// Client ID Metadata Document (CIMD, src/oauth/cimd.ts) the web app serves
// at /app/oauth-client.json and uses as its own `client_id`. Pure data: the
// field names and values are checked against
// `isValidClientMetadataDocShape`/`ClientMetadataDocument` in
// src/oauth/cimd.ts (client_id must equal the document's own URL;
// redirect_uris must be an array of strings) — the extra fields
// (client_name, token_endpoint_auth_method, grant_types, response_types)
// are not required by that validator but are standard OAuth client metadata
// a well-behaved authorization server may also read.
export interface ClientMetadataDocument {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: string;
  grant_types: string[];
  response_types: string[];
}

export function clientMetadata(host: string): ClientMetadataDocument {
  return {
    client_id: `https://${host}/app/oauth-client.json`,
    client_name: "Vault Web",
    redirect_uris: [`https://${host}/app/callback`],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}
