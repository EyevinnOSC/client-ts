// Publish the generated API documentation (./docs) to a My Page site.
//
// publishToMyPages() in @osaas/client-web always creates the site first and
// fails if it exists, so this script reuses the existing page on re-publish.
//
// Requires `npm run build && npm run build:doc` and OSC_ACCESS_TOKEN, a
// personal access token for the workspace that owns the page.
const {
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync
} = require('fs');
const { join, sep } = require('path');
const { Context, createFetch } = require('../packages/core/lib');
const {
  createMyPage,
  getPageUploadUrls,
  uploadFileToPresignedTarget,
  finalizeMyPagePublish,
  MAX_UPLOAD_FILES_PER_REQUEST
} = require('../packages/web/lib/mypage');

const PAGE_NAME = process.env.DOCS_PAGE_NAME || 'liivo-apidocs';
const DOCS_DIR = join(__dirname, '..', 'docs');

// My Page rejects "@" in file names, and jsdoc names the module pages
// "module-@osaas_client-core.html". Rename those files and the links to them.
function renameUnsupportedFiles() {
  const entries = readdirSync(DOCS_DIR, { recursive: true });
  const renames = entries
    .filter((entry) => entry.includes('@'))
    .map((entry) => [entry, entry.replace(/@/g, '')]);
  for (const entry of entries.filter((e) => /\.(html|js)$/.test(e))) {
    const path = join(DOCS_DIR, entry);
    const content = readFileSync(path, 'utf8');
    const updated = renames.reduce(
      (text, [from, to]) => text.split(from).join(to),
      content
    );
    if (updated !== content) {
      writeFileSync(path, updated);
    }
  }
  for (const [from, to] of renames) {
    renameSync(join(DOCS_DIR, from), join(DOCS_DIR, to));
  }
}

// Connections to the API and the storage are now and then reset.
async function withRetry(action, attempts = 5) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await action();
    } catch (err) {
      if (attempt >= attempts) {
        throw err;
      }
      console.log(`${err.message}, retrying (${attempt}/${attempts - 1})`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
}

async function findOrCreatePage(ctx) {
  const url = new URL(
    '/mypages',
    `https://deploy.svc.${ctx.getEnvironment()}.osaas.io`
  );
  const pages = await withRetry(() =>
    createFetch(url, {
      headers: { 'x-pat-jwt': `Bearer ${ctx.getPersonalAccessToken()}` }
    })
  );
  return (
    pages.find((page) => page.name === PAGE_NAME) ||
    (await createMyPage(PAGE_NAME, ctx))
  );
}

async function main() {
  renameUnsupportedFiles();
  const files = readdirSync(DOCS_DIR, { recursive: true })
    .filter((entry) => statSync(join(DOCS_DIR, entry)).isFile())
    .map((entry) => ({
      path: entry.split(sep).join('/'),
      size: statSync(join(DOCS_DIR, entry)).size
    }));
  // The publish below prunes everything not in this list, so never publish a
  // build that is missing its entry page.
  if (!files.some((file) => file.path === 'index.html')) {
    throw new Error(`No index.html in ${DOCS_DIR}, refusing to publish`);
  }

  const ctx = new Context({ environment: 'prod' });
  const page = await findOrCreatePage(ctx);

  for (let i = 0; i < files.length; i += MAX_UPLOAD_FILES_PER_REQUEST) {
    const batch = files.slice(i, i + MAX_UPLOAD_FILES_PER_REQUEST);
    const { uploads } = await withRetry(() =>
      getPageUploadUrls(page.id, batch, ctx)
    );
    for (const target of uploads) {
      await withRetry(() =>
        uploadFileToPresignedTarget(join(DOCS_DIR, target.path), target)
      );
    }
  }

  const published = await withRetry(() =>
    finalizeMyPagePublish(
      page.id,
      files.map((file) => file.path),
      ctx
    )
  );
  console.log(`Published ${files.length} files to ${published.url}`);
}

main().catch((err) => {
  console.error(err.message);
  if (err.cause) {
    console.error(`Cause: ${err.cause.code} ${err.cause.message}`);
  }
  process.exit(1);
});
