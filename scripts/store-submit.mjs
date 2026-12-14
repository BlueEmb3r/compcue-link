// Sends the Microsoft Store package of a release to Partner Center and submits it for certification.
// Used by the "store" job of .github/workflows/build.yml, after a release. Uses the Microsoft Store submission API
// (https://learn.microsoft.com/windows/uwp/monetize/create-and-manage-submissions-using-windows-store-services)
// with an Entra application that has the Manager role in Partner Center.
//
//   node scripts/store-submit.mjs <package.msix>      (set DRY_RUN=1 to only log in and read the app)
//
// Environment: STORE_TENANT_ID, STORE_CLIENT_ID, STORE_CLIENT_SECRET, STORE_PRODUCT_ID (the Store id, 9P...).
// Nothing secret is printed. The package goes up as is: the Store signs it.
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";

const env = (k) => { const v = process.env[k]; if (!v) { console.error(`${k} is not set`); process.exit(2); } return v; };
const tenant = env("STORE_TENANT_ID"), clientId = env("STORE_CLIENT_ID"), secret = env("STORE_CLIENT_SECRET"), product = env("STORE_PRODUCT_ID");
const file = process.argv[2];
if (!file) { console.error("usage: store-submit.mjs <package.msix>"); process.exit(2); }
const API = "https://manage.devcenter.microsoft.com/v1.0/my";

async function token() {
  const r = await fetch(`https://login.microsoftonline.com/${tenant}/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: secret, resource: "https://manage.devcenter.microsoft.com" }),
  });
  if (!r.ok) throw new Error(`sign-in to Partner Center failed (${r.status}): ${(await r.text()).slice(0, 300)}`);
  return (await r.json()).access_token;
}
const tk = await token();
async function api(method, path, body) {
  const r = await fetch(`${API}${path}`, { method, headers: { authorization: `Bearer ${tk}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status}: ${text.slice(0, 600)}`);
  return text ? JSON.parse(text) : {};
}

const app = await api("GET", `/applications/${product}`);
console.log(`app ${app.primaryName ?? product}; ` + (app.pendingApplicationSubmission ? `pending submission ${app.pendingApplicationSubmission.id}` : "no pending submission"));
if (process.env.DRY_RUN) { console.log("dry run: signed in and read the app, nothing changed"); process.exit(0); }

// a submission still in progress would block a new one: remove it only if it was never sent (the API refuses otherwise)
if (app.pendingApplicationSubmission) {
  await api("DELETE", `/applications/${product}/submissions/${app.pendingApplicationSubmission.id}`);
  console.log("removed an unsent pending submission");
}
const sub = await api("POST", `/applications/${product}/submissions`);
const id = sub.id;
console.log(`created submission ${id}`);

// the new package replaces the old ones
const zipDir = mkdtempSync(join(tmpdir(), "store-"));
const name = basename(file);
const zip = join(zipDir, "package.zip");
execFileSync("zip", ["-j", "-q", zip, file]);
for (const p of sub.applicationPackages ?? []) p.fileStatus = "PendingDelete";
sub.applicationPackages = [...(sub.applicationPackages ?? []), { fileName: name, fileStatus: "PendingUpload", minimumDirectXVersion: "None", minimumSystemRam: "None" }];
await api("PUT", `/applications/${product}/submissions/${id}`, sub);

const up = await fetch(sub.fileUploadUrl, { method: "PUT", headers: { "x-ms-blob-type": "BlockBlob" }, body: readFileSync(zip) });
if (!up.ok) throw new Error(`upload failed (${up.status})`);
console.log(`uploaded ${name}`);

await api("POST", `/applications/${product}/submissions/${id}/commit`);
for (let i = 0; i < 90; i++) {
  await new Promise((r) => setTimeout(r, 20000));
  const s = await api("GET", `/applications/${product}/submissions/${id}/status`);
  console.log(`status: ${s.status}`);
  if (s.status === "CommitFailed" || s.status?.endsWith("Failed")) { console.error(JSON.stringify(s.statusDetails ?? {}, null, 1).slice(0, 1500)); process.exit(1); }
  // once it is in certification (or later) it is the Store's turn; it publishes on its own afterwards
  if (["PreProcessing", "Certification", "Release", "Publishing", "Published"].includes(s.status)) { console.log("submitted for certification"); process.exit(0); }
}
console.error("still committing after 30 minutes"); process.exit(1);
