async function main(): Promise<void> {
  const share = new URLSearchParams(location.search).get("shared");
  if (share) {
    const { openEncryptedShareViewer } = await import("@/features/workspace/encrypted-share");
    await openEncryptedShareViewer(share);
    return;
  }
  const { startBackendWorkbench } = await import("./backend-workbench.js");
  await startBackendWorkbench();
}

void main();
