import { copyFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = new URL("../../", import.meta.url);
const dest = new URL("website/public/media/", root);
await mkdir(dest, { recursive: true });
await Promise.all(
  [
    "ssh-workspace",
    "multi-host-dashboard",
    "file-transfer-workspace",
    "settings-shortcuts",
  ].map(async (name) => {
    await sharp(fileURLToPath(new URL("screenshots/" + name + ".png", root)))
      .resize({ width: 1600, withoutEnlargement: true })
      .webp({ quality: 90 })
      .toFile(fileURLToPath(new URL(name + ".webp", dest)));
  }),
);
// Keep the entire terminal workspace visible in a landscape link preview.
await sharp(fileURLToPath(new URL("screenshots/ssh-workspace.png", root)))
  .resize(1200, 630, { fit: "contain", background: "#10181e" })
  .png()
  .toFile(fileURLToPath(new URL("ssh-workspace-social.png", dest)));

for (const name of ["r-shell-logo.svg", "r-shell-icon.svg"]) {
  await copyFile(new URL("src/assets/" + name, root), new URL(name, dest));
}
