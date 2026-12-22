import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectVisionFolder } from '../src/backends/gemini-desktop/vision-folder.mjs';

// 1x1 transparent PNG sample so both extension checks and magic-byte checks pass.
const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

const VISION_PROMPT = '检查截图的配色';
const NORMAL_PROMPT = '整理函数命名并补充注释';

function withTempRoot(fn) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gd-vision-policy-')));
  try {
    return fn(base);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

function makeImageDir(dirPath, filenames = ['screen.png']) {
  mkdirSync(dirPath, { recursive: true });
  for (const name of filenames) {
    writeFileSync(join(dirPath, name), SAMPLE_PNG);
  }
  return dirPath;
}

test('returns unique registered image subdirectory inside cwd when prompt has vision intent and no images are passed', () => {
  withTempRoot(base => {
    const cwd = join(base, 'ws');
    const shots = makeImageDir(join(cwd, 'shots'), ['ui.png', 'palette.png']);

    const settings = {
      visionFolders: [shots],
      visionAutoConnect: true
    };

    assert.equal(
      selectVisionFolder({ cwd, settings, prompt: VISION_PROMPT }),
      shots
    );
    assert.equal(
      selectVisionFolder({ cwd, settings, images: [], prompt: VISION_PROMPT }),
      shots
    );
  });
});

test('returns cwd itself when cwd is the unique registered pure image directory', () => {
  withTempRoot(base => {
    const cwd = makeImageDir(join(base, 'ws'), ['hero.png']);
    const settings = {
      visionFolders: [cwd],
      visionAutoConnect: true
    };

    assert.equal(
      selectVisionFolder({ cwd, settings, images: [], prompt: VISION_PROMPT }),
      cwd
    );
  });
});

test('ignores registered folders outside cwd and selects the unique valid folder inside cwd', () => {
  withTempRoot(base => {
    const cwd = join(base, 'ws');
    const inside = makeImageDir(join(cwd, 'shots'), ['a.png']);
    const outside = makeImageDir(join(base, 'other-project', 'shots'), ['b.png']);

    const settings = {
      visionFolders: [outside, inside],
      visionAutoConnect: true
    };

    assert.equal(
      selectVisionFolder({ cwd, settings, images: [], prompt: VISION_PROMPT }),
      inside
    );
  });
});

test('returns null when visionAutoConnect is disabled', () => {
  withTempRoot(base => {
    const cwd = join(base, 'ws');
    const shots = makeImageDir(join(cwd, 'shots'));

    const settings = {
      visionFolders: [shots],
      visionAutoConnect: false
    };

    assert.equal(
      selectVisionFolder({ cwd, settings, images: [], prompt: VISION_PROMPT }),
      null
    );
  });
});

test('returns null when non-empty images are already provided', () => {
  withTempRoot(base => {
    const cwd = join(base, 'ws');
    const shots = makeImageDir(join(cwd, 'shots'), ['screen.png']);

    const settings = {
      visionFolders: [shots],
      visionAutoConnect: true
    };

    assert.equal(
      selectVisionFolder({
        cwd,
        settings,
        images: ['shots/screen.png'],
        prompt: VISION_PROMPT
      }),
      null
    );
  });
});

test('returns null for ordinary non-vision prompts', () => {
  withTempRoot(base => {
    const cwd = join(base, 'ws');
    const shots = makeImageDir(join(cwd, 'shots'));

    const settings = {
      visionFolders: [shots],
      visionAutoConnect: true
    };

    assert.equal(
      selectVisionFolder({ cwd, settings, images: [], prompt: NORMAL_PROMPT }),
      null
    );
  });
});

test('returns null when no visionFolders are registered', () => {
  withTempRoot(base => {
    const cwd = join(base, 'ws');
    makeImageDir(join(cwd, 'shots'));

    assert.equal(
      selectVisionFolder({
        cwd,
        settings: { visionFolders: [], visionAutoConnect: true },
        images: [],
        prompt: VISION_PROMPT
      }),
      null
    );
  });
});

test('returns null when multiple registered image folders match inside cwd', () => {
  withTempRoot(base => {
    const cwd = join(base, 'ws');
    const shotsA = makeImageDir(join(cwd, 'shots-a'), ['a.png']);
    const shotsB = makeImageDir(join(cwd, 'shots-b'), ['b.png']);

    assert.equal(
      selectVisionFolder({
        cwd,
        settings: { visionFolders: [shotsA, shotsB], visionAutoConnect: true },
        images: [],
        prompt: VISION_PROMPT
      }),
      null
    );
  });
});

test('returns null when registered folder is a parent directory of cwd', () => {
  withTempRoot(base => {
    const parent = makeImageDir(join(base, 'parent'), ['parent.png']);
    const cwd = join(parent, 'child-ws');
    mkdirSync(cwd, { recursive: true });

    assert.equal(
      selectVisionFolder({
        cwd,
        settings: { visionFolders: [parent], visionAutoConnect: true },
        images: [],
        prompt: VISION_PROMPT
      }),
      null
    );
  });
});

test('returns null for sibling directory with similar path prefix', () => {
  withTempRoot(base => {
    const cwd = join(base, 'ws');
    mkdirSync(cwd, { recursive: true });
    const siblingPrefix = makeImageDir(join(base, 'ws-extra'), ['a.png']);
    const siblingNested = makeImageDir(join(base, 'ws2', 'shots'), ['b.png']);

    assert.equal(
      selectVisionFolder({
        cwd,
        settings: { visionFolders: [siblingPrefix], visionAutoConnect: true },
        images: [],
        prompt: VISION_PROMPT
      }),
      null
    );

    assert.equal(
      selectVisionFolder({
        cwd,
        settings: { visionFolders: [siblingNested], visionAutoConnect: true },
        images: [],
        prompt: VISION_PROMPT
      }),
      null
    );
  });
});

test('returns null when registered folder is a symlink or traverses a symlinked parent', () => {
  withTempRoot(base => {
    const cwd = join(base, 'ws');
    const realInside = makeImageDir(join(cwd, 'real', 'shots'), ['a.png']);
    const realOutside = makeImageDir(join(base, 'outside-shots'), ['b.png']);

    const leafLinkInside = join(cwd, 'link-inside');
    const leafLinkOutside = join(cwd, 'link-outside');
    const parentLink = join(cwd, 'link-parent');

    symlinkSync(realInside, leafLinkInside);
    symlinkSync(realOutside, leafLinkOutside);
    symlinkSync(join(cwd, 'real'), parentLink);

    for (const candidate of [
      leafLinkInside,
      leafLinkOutside,
      join(parentLink, 'shots')
    ]) {
      assert.equal(
        selectVisionFolder({
          cwd,
          settings: { visionFolders: [candidate], visionAutoConnect: true },
          images: [],
          prompt: VISION_PROMPT
        }),
        null,
        `expected symlink candidate to be rejected: ${candidate}`
      );
    }
  });
});

test('returns null for missing path or non-directory file path', () => {
  withTempRoot(base => {
    const cwd = join(base, 'ws');
    const missingDir = join(cwd, 'does-not-exist');
    const singleFile = join(cwd, 'only.png');

    mkdirSync(cwd, { recursive: true });
    writeFileSync(singleFile, SAMPLE_PNG);

    for (const candidate of [missingDir, singleFile]) {
      assert.equal(
        selectVisionFolder({
          cwd,
          settings: { visionFolders: [candidate], visionAutoConnect: true },
          images: [],
          prompt: VISION_PROMPT
        }),
        null,
        `expected non-directory candidate to return null: ${candidate}`
      );
    }
  });
});
