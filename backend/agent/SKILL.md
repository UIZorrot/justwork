# JustWork Agent Skill

For V2 workspaces, use the JustWork CLI on an authorized device. The CLI decrypts locally with the workspace password. The server receives device signatures and ciphertext. For a handoff marked V1, follow [Legacy workspaces](#legacy-workspaces).

## Connect a V2 device

When a workspace requires member sign-in, use a member login code in the local CLI after entering the workspace password. Use `--member-code-file` with a separate access-restricted local file for unattended execution. Keep both credentials out of the Agent conversation.

1. Run `justwork remote device` and give the public device ID to the workspace owner.
2. The owner grants the ID under **Workspace info → Device access**. Obtain the workspace ID and approved API hostname from the owner.
3. Run a read command and enter the password at the local prompt. In non-interactive execution, use `--password-file` with a local access-restricted file. Keep the password, private key and decrypted content in the authorized environment.

```sh
justwork remote --backend https://justworkapi.txzy.net tree <workspace-id>
justwork remote --backend https://justworkapi.txzy.net get <workspace-id> <document-id>
justwork remote --backend https://justworkapi.txzy.net set-markdown <workspace-id> <document-id> --file <local-markdown>
```

Read the directory before selecting a document. Run `remote get` again for each fresh read. It merges acknowledged Markdown updates into the document locally and reports the workspace cursor. Confirm the target and intended change before writing. The CLI checks the revision and cursor for concurrent edits.

## Discovery and errors

The approved API's `/openapi.json` describes the V2 ciphertext transport. A terminal HTTP client can check public discovery. Retry a public discovery GET once for a timeout or HTTP 502, 503 or 504.

If the actual response includes `cf-mitigated: challenge`, record the request URL, HTTP status and CF-Ray for the operator. A page reader failure alone is insufficient evidence of an API failure. For a V2 workspace returning HTTP 403, ask the owner to check device authorization.

## Legacy workspaces

Before reading a V1 workspace, check `GET /v1/member-auth/{workspace_id}` on the approved backend. With `version: 1` and `active: false`, use the existing workspace password only. With `active: true`, use the password and the assigned member code. The current JustWork CLI selects the protocol automatically and attaches the member session when required.

Read the directory with `POST /v1/workspaces/{workspace_id}/tree` and a JSON `password` field, then read the chosen item with `POST /v1/workspaces/{workspace_id}/items/{item_id}`. With member sign-in enabled, both requests also require `X-JustWork-Member-Session`. The V1 server decrypts content to fulfill requests. Take credentials through private local input. Use the revision from the item read when making a confirmed, signed edit.

If a page reader cannot fetch the Skill or OpenAPI, check the same URL with a terminal HTTP client. Report the actual HTTP status, and for a Cloudflare challenge also include `CF-Ray`.

```
GET /v1/health
GET /openapi.json
GET /agent/SKILL.md
```
