/**
 * `toBeInViewport` on an Electron window through the public API: the share
 * of an element's box that shows once the window and every ancestor that
 * clips it have cut it, measured as the page renders it.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { launch, type Context, type Locator } from '@e2e-dev/core';
import { expect } from 'e2e';
import { electron } from '../../src/engine.ts';
import { electronBinary } from './electron-binary.ts';

const PAGE = `<!doctype html><style>body{margin:0}</style>
  <div style="display:contents;overflow:hidden"><button style="width:100px;height:40px">Contents</button></div>
  <span style="overflow:hidden"><svg width="100" height="40"><g style="overflow:hidden"><svg width="100" height="40" style="overflow:hidden"><a href="#"><rect width="100" height="40"/><text x="10" y="20">Vector</text></a></svg></g></svg></span>
  <div style="transform:scale(2);transform-origin:0 0;width:100px;height:40px;overflow:hidden"><button style="width:100px;height:40px">Scaled</button></div>
  <div style="overflow:clip;transform:translateZ(0);width:100px;height:40px"><button style="position:fixed;left:150px;top:0;width:50px;height:20px">Pinned</button></div>
  <div style="overflow:hidden;width:100px;height:40px;margin-top:20px"><button style="position:fixed;left:300px;top:0;width:50px;height:20px">Floating</button></div>
  <div style="overflow:hidden;width:100px;height:40px"><span style="position:relative"><button style="position:absolute;left:300px;top:0;width:50px;height:20px">Clipped</button></span></div>
  <svg width="200" height="40"><svg width="40" height="40"><a href="#" aria-label="Outside"><rect x="60" width="20" height="20"/></a></svg></svg>
  <div style="overflow:hidden;width:100px;height:40px"><span style="transform:scale(2)"><button style="position:fixed;left:300px;top:150px;width:50px;height:20px">InlineFloating</button></span></div>
  <svg style="position:absolute;left:300px;top:200px" width="100" height="100"><svg x="30" y="30" width="40" height="40" transform="rotate(45 50 50)"><a href="#" aria-label="Turned"><rect x="10" y="10" width="20" height="20"/></a></svg></svg>
  <div style="position:absolute;left:0;top:0;overflow:clip;container-type:inline-size;width:100px;height:40px"><button style="position:fixed;left:400px;top:100px;width:50px;height:20px">Queried</button></div>
  <div style="position:absolute;left:300px;top:100px;transform:scaleX(-1);border-left:40px solid;width:100px;height:40px;overflow:hidden"><button style="width:100px;height:40px">Mirrored</button></div>
  <div id="host" style="position:absolute;left:0;top:340px"><button style="margin-left:75px;width:50px;height:20px">Slotted</button></div>
  <script>document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<div style="overflow:hidden;width:100px"><slot></slot></div>'</script>
  <div style="position:absolute;left:420px;top:0;transform:translateZ(0);overflow:hidden;width:10px;height:10px"><dialog id="modal"><button>InDialog</button></dialog><div id="pop" popover><button>InPopover</button></div></div>
  <svg style="position:absolute;left:200px;top:200px" width="250" height="40"><svg width="40" height="40" transform="translate(100,0) scale(1)"><a href="#" aria-label="Moved"><rect width="20" height="20"/></a></svg></svg>
  <div style="position:absolute;left:0;top:250px;overflow:hidden;width:150.09375px;height:40px"><button style="position:absolute;left:100%;top:0;width:40px;height:20px">Beyond</button></div>
  <svg style="position:absolute;left:0;top:300px" width="200" height="60"><foreignObject width="50" height="50" style="overflow:hidden"><div style="width:150px"><button style="margin-left:80px;width:40px;height:20px">InForeign</button></div></foreignObject></svg>
  <div style="position:absolute;left:0;top:0;overflow:hidden;width:100px;height:40px;will-change:transform-origin, perspective-origin"><button style="position:fixed;left:200px;top:100px;width:50px;height:20px">Origin</button></div>
  <div style="position:absolute;left:0;top:0;overflow:hidden;width:100px;height:40px"><span style="contain:paint"><button style="position:fixed;left:250px;top:100px;width:50px;height:20px">InlineContained</button></span></div>
  <div style="position:absolute;left:200px;top:200px;transform:rotate(90deg);border-left:50px solid;width:200px;height:40px;overflow:hidden"><button style="margin-left:-45px;width:40px;height:40px;display:block">Bordered</button></div>
  <div style="position:absolute;left:350px;top:250px;transform:rotate(90deg);border-top:40px solid;width:100px;height:40px;overflow:hidden"><button style="margin-left:40px;width:10px;height:10px;padding:0;border:0;display:block">Upright</button></div>
  <svg style="position:absolute;left:0;top:340px" width="250" height="40"><svg width="40" height="40" style="transform:translate(100px,0)"><a href="#" aria-label="ShiftedIn"><rect x="10" width="20" height="20"/></a><a href="#" aria-label="ShiftedOut"><rect x="-100" width="20" height="20"/></a></svg></svg>
  <svg style="position:absolute;left:250px;top:300px" width="200" height="80"><foreignObject style="width:80px;height:50px;overflow:hidden"><button style="width:40px;height:20px">Styled</button></foreignObject><foreignObject width="40" height="40" style="x:100px;overflow:hidden"><button style="width:20px;height:20px">Placed</button></foreignObject></svg>
  <svg style="position:absolute;left:0;top:300px" width="200" height="40"><foreignObject width="40" height="40" style="width:160px;overflow:hidden"><button style="margin-left:100px;width:40px;height:20px">Widened</button></foreignObject></svg>
  <svg style="position:absolute;left:300px;top:0;border-left:50px solid;overflow:hidden" width="100" height="40"><a href="#" aria-label="UnderBorder"><rect x="-40" width="30" height="30"/></a></svg>
  <svg style="position:absolute;left:300px;top:50px;padding-left:50px;overflow:hidden" width="100" height="40"><a href="#" aria-label="InPadding"><rect x="-40" width="30" height="30"/></a></svg>
  <div style="position:absolute;left:100px;top:200px;width:150.6px;height:40px;border:10px solid;overflow:hidden"><button style="position:absolute;right:100%;top:0;width:40px;height:20px">Before</button></div>
  <div style="position:absolute;left:0;top:150px;width:150.3px;height:40px;border:10px solid;overflow:hidden"><button style="display:block;width:100%;height:40px;padding:0;border:0">Filling</button></div>
  <svg style="position:absolute;left:0;top:200px" viewBox="100 100 200 200" width="200" height="200"><svg x="100" y="100" width="50" height="50" style="transform:scale(2)"><a href="#" aria-label="Viewed"><rect x="10" y="10" width="20" height="20"/></a></svg><svg x="100" y="100" width="50" height="50" transform="translate(-50,0) scale(2)"><a href="#" aria-label="ViewedMoved"><rect x="10" y="10" width="20" height="20"/></a></svg></svg>
  <div style="position:absolute;left:200px;top:260px;width:160px;height:40px;transform:rotate(45deg);overflow-x:clip;overflow-y:visible"><button style="position:relative;left:60px;top:-70px;width:20px;height:20px">Leaning</button></div>
  <div style="position:absolute;left:200px;top:150px;width:100px;height:100px;transform:rotate(45deg);overflow-x:clip;overflow-y:visible"><button style="position:absolute;left:120px;top:0;width:20px;height:20px;padding:0;border:0">PastStrip</button><button style="position:absolute;left:40px;top:-60px;width:20px;height:20px;padding:0;border:0">InStrip</button></div>
  <div style="position:absolute;left:470px;top:50px;width:0;height:100px;transform:rotate(45deg);overflow-x:clip;overflow-y:visible"><button style="position:absolute;left:-10px;top:40px;width:20px;height:20px;padding:0;border:0">Straddling</button></div>
  <div style="position:absolute;left:470px;top:150px;width:0;height:100px;transform:rotate(45deg);overflow-x:clip;overflow-y:visible;overflow-clip-margin:5px"><button style="position:absolute;left:-10px;top:40px;width:20px;height:20px;padding:0;border:0">StraddlingMargined</button></div>
  <div style="position:absolute;left:300px;top:250px;width:100px;height:100px;transform:rotate(45deg);overflow-x:clip;overflow-y:visible"><div style="position:absolute;left:101px;top:0;width:100px;height:100px;overflow-x:clip;overflow-y:visible"><button style="position:absolute;left:-60px;top:0;width:80px;height:40px;padding:0;border:0">Apart</button></div></div>
  <div style="position:absolute;left:300px;top:120px;width:100px;height:100px;transform:rotate(45deg);overflow-x:clip;overflow-y:visible"><div style="position:absolute;left:50px;top:0;width:100px;height:100px;overflow-x:clip;overflow-y:visible"><button style="position:absolute;left:10px;top:0;width:20px;height:20px;padding:0;border:0">Shared</button></div></div>
  <div style="position:absolute;left:150px;top:250px;width:100px;height:100px;transform:rotate(45deg);overflow-x:clip;overflow-y:visible"><div style="position:absolute;left:100px;top:0;width:100px;height:100px;overflow-x:clip;overflow-y:visible"><button style="position:absolute;left:-60px;top:0;width:80px;height:40px;padding:0;border:0">Touching</button></div></div>
  <div style="position:absolute;left:0;top:0;overflow:hidden;width:100px;height:40px;will-change:-webkit-transform"><button style="position:fixed;left:200px;top:150px;width:50px;height:20px">Prefixed</button></div>
  <div style="position:absolute;left:0;top:0;overflow:hidden;width:100px;height:40px;will-change:TRANSFORM"><button style="position:fixed;left:300px;top:150px;width:50px;height:20px">Capital</button></div>
  <svg style="position:absolute;left:0;top:360px" width="300" height="40"><svg width="40" height="40" style="translate:calc(50% + 10px) 0"><a href="#" aria-label="Calculated"><rect width="20" height="20"/></a></svg></svg>
  <button style="position:absolute;left:460px;top:360px;width:1px;height:20px;padding:0;border:0;transform:scaleX(.005)">Thin</button>
  <div style="position:absolute;left:300px;top:360px;overflow:clip;overflow-clip-margin:20px;transform:translateZ(0);width:100px;height:40px"><button style="position:fixed;left:105px;top:5px;width:10px;height:10px;padding:0;border:0">Margined</button><button style="position:fixed;left:125px;top:5px;width:10px;height:10px;padding:0;border:0">MarginedOut</button></div>
  <button style="position:absolute;left:400px;top:380px;width:1px;height:20px;padding:0;border:0;transform:scaleX(.00005)">Thinnest</button>
  <svg style="position:absolute;left:0;top:380px" width="200" height="20"><svg width="100" height="20"><set attributeName="width" to="40" fill="freeze"/><a href="#" aria-label="Animated"><rect x="60" width="20" height="20"/></a></svg></svg>
  <div style="position:absolute;left:200px;top:20px;perspective:220px"><div style="transform:rotateY(40deg);border:10px solid;border-right-width:60px;overflow:hidden;width:100px;height:40px"><button style="margin-left:70px;width:30px;height:20px;padding:0;border:0">Tilted</button></div></div>
  <div style="position:absolute;left:150px;top:60px;width:100px;height:100px;transform:matrix(.8,.8,-.8,.8,0,0);overflow-x:clip;overflow-y:visible"><button style="position:absolute;left:80px;top:55px;width:40px;height:40px;padding:0;border:0;transform:rotate(-45deg)">Halved</button></div>
  <svg style="position:absolute;left:100px;top:100px" width="200" height="200"><svg width="70" height="70" transform="rotate(90 35 35)" style="overflow-x:clip;overflow-y:visible"><a href="#" aria-label="Sideways"><rect x="75" width="20" height="20"/></a></svg></svg>
  <div style="position:absolute;left:0;top:0;contain:paint;width:100px;height:40px"><button style="position:fixed;left:200px;top:120px;width:50px;height:20px">Painted</button></div>
  <div style="position:absolute;left:0;top:0;contain:strict;width:100px;height:40px"><button style="position:fixed;left:260px;top:120px;width:50px;height:20px">Strict</button></div>
  <div style="position:absolute;left:0;top:0;contain:paint;overflow-clip-margin:20px;width:100px;height:40px"><button style="position:fixed;left:105px;top:5px;width:10px;height:10px;padding:0;border:0">PaintedMargined</button></div>
  <div style="position:absolute;left:0;top:0;overflow:hidden;transform-style:preserve-3d;width:100px;height:40px"><button style="position:fixed;left:200px;top:180px;width:50px;height:20px">Preserved</button></div>
  <div style="position:absolute;left:0;top:0;overflow:hidden;will-change:contain;width:100px;height:40px"><button style="position:fixed;left:260px;top:180px;width:50px;height:20px">WillContain</button></div>
  <div style="position:absolute;left:300px;top:280px;transform:translateZ(1px);border:30px solid;overflow:hidden;width:100px;height:40px"><button style="position:relative;left:-30px;width:20px;height:20px;padding:0;border:0">InBorder</button></div>`;

/** Expects `locator` to match one element that is out of view: `not.toBeInViewport()` alone passes on a locator that matches nothing. */
async function expectOutOfView(locator: Locator): Promise<void> {
  await expect(locator).toHaveCount(1);
  await expect(locator).not.toBeInViewport();
}

const MAIN = `const { app, BrowserWindow } = require('electron');
app.whenReady().then(() => new BrowserWindow({ show: false, width: 500, height: 400, useContentSize: true }).loadURL('data:text/html,' + encodeURIComponent(process.env.E2E_PAGE)));
`;

describe('toBeInViewport on Electron', () => {
  let directory = '';
  let session: Context<ReturnType<typeof electron>>;

  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), 'e2e-electron-viewport-'));
    writeFileSync(path.join(directory, 'main.js'), MAIN);
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name: 'viewport-test', main: 'main.js' }));
    session = await launch(electron({ executablePath: electronBinary(), env: { E2E_PAGE: PAGE } }), { app: { appPath: '.' }, cwd: directory });
    await session.app.open();
  });

  afterAll(async () => {
    try {
      await session?.dispose();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('counts an element whole when an ancestor that lays out no box of its own sets overflow', async () => {
    await expect(session.screen.getByRole('button', 'Contents')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('link', 'Vector')).toBeInViewport({ ratio: 1 });
  });

  it('counts an element a transform draws thinner than a pixel whole when all of it is in view', async () => {
    await expect(session.screen.getByRole('button', 'Thin')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('button', 'Thinnest')).toBeInViewport({ ratio: 1 });
  });

  it('clips a fixed element at the overflow-clip-margin of an overflow: clip ancestor that contains it', async () => {
    await expect(session.screen.getByRole('button', 'Margined')).toBeInViewport({ ratio: 1 });
    await expectOutOfView(session.screen.getByRole('button', 'MarginedOut'));
  });

  it('clips an element at the edges of a scaled ancestor as the page draws them', async () => {
    await expect(session.screen.getByRole('button', 'Scaled')).toBeInViewport({ ratio: 1 });
  });

  it('clips a fixed element by an ancestor a transform makes its containing block, and by no other', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Pinned'));
    await expect(session.screen.getByRole('button', 'Floating')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('button', 'InlineFloating')).toBeInViewport({ ratio: 1 });
  });

  it('clips a fixed element by a size container only in the Chromium versions that make it the containing block, through Chrome 128', async () => {
    const chromium = Number.parseInt(/Chrome\/(\d+)/.exec(await session.screen.evaluate(() => navigator.userAgent))?.[1] ?? '', 10);
    if (chromium < 130) await expectOutOfView(session.screen.getByRole('button', 'Queried'));
    else await expect(session.screen.getByRole('button', 'Queried')).toBeInViewport({ ratio: 1 });
  });

  it('clips an absolute element by the ancestors above the inline box that positions it', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Clipped'));
  });

  it('clips a shape at the viewport of the nested svg it is in', async () => {
    await expectOutOfView(session.screen.getByRole('link', 'Outside'));
  });

  it('clips an element inside a mirrored ancestor at that ancestor\'s edges as drawn, its border on the far side', async () => {
    await expect(session.screen.getByRole('button', 'Mirrored')).toBeInViewport({ ratio: 1 });
  });

  it('clips a slotted element by the shadow tree it is drawn in', async () => {
    await expect(session.screen.getByRole('button', 'Slotted')).toBeInViewport({ ratio: 0.4 });
    await expect(session.screen.getByRole('button', 'Slotted')).not.toBeInViewport({ ratio: 0.6 });
  });

  it('clips a shape at the viewport of a nested svg as an animation sizes it', async () => {
    await expectOutOfView(session.screen.getByRole('link', 'Animated'));
  });

  it('clips a shape at the viewport of a nested svg where its own transform moves it', async () => {
    await expect(session.screen.getByRole('link', 'Moved')).toBeInViewport({ ratio: 1 });
  });

  it('clips a shape at the box around a rotated nested svg\'s viewport', async () => {
    await expect(session.screen.getByRole('link', 'Turned')).toBeInViewport({ ratio: 1 });
  });

  it('counts an element just past the far edge of an ancestor with a fractional width as clipped whole', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Beyond'));
  });

  it('clips an element in a foreignObject at the foreignObject\'s box', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'InForeign'));
  });

  it('leaves a fixed element unclipped by an ancestor whose will-change names only transform-origin or perspective-origin', async () => {
    await expect(session.screen.getByRole('button', 'Origin')).toBeInViewport({ ratio: 1 });
  });

  it('leaves a fixed element unclipped by containment on an inline box, where it does not apply', async () => {
    await expect(session.screen.getByRole('button', 'InlineContained')).toBeInViewport({ ratio: 1 });
  });

  it('clips an element inside a rotated ancestor at that ancestor\'s padding box as drawn, its borders turned with it', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Bordered'));
    await expect(session.screen.getByRole('button', 'Upright')).toBeInViewport({ ratio: 1 });
  });

  it('clips a shape at the viewport of a nested svg where its CSS transform moves it', async () => {
    await expect(session.screen.getByRole('link', 'ShiftedIn')).toBeInViewport({ ratio: 1 });
    await expectOutOfView(session.screen.getByRole('link', 'ShiftedOut'));
  });

  it('clips an element in a foreignObject at the box its style sizes and places', async () => {
    await expect(session.screen.getByRole('button', 'Styled')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('button', 'Placed')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('button', 'Widened')).toBeInViewport({ ratio: 1 });
  });

  it('clips a shape at the viewport of a nested svg that an offset with calc() moves', async () => {
    await expect(session.screen.getByRole('link', 'Calculated')).toBeInViewport({ ratio: 1 });
  });

  it('clips a shape at the content box of the outer svg, inside its border and padding', async () => {
    await expectOutOfView(session.screen.getByRole('link', 'UnderBorder'));
    await expectOutOfView(session.screen.getByRole('link', 'InPadding'));
  });

  it('clips an element at the padding box of a bordered ancestor with a fractional width', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Before'));
    await expect(session.screen.getByRole('button', 'Filling')).toBeInViewport({ ratio: 1 });
  });

  it('scales a nested svg about the origin of the viewBox above it', async () => {
    await expect(session.screen.getByRole('link', 'Viewed')).toBeInViewport({ ratio: 1 });
    await expect(session.screen.getByRole('link', 'ViewedMoved')).toBeInViewport({ ratio: 1 });
  });

  it('leaves an element unclipped along a screen axis where a rotated ancestor clips only one of its own axes', async () => {
    await expect(session.screen.getByRole('button', 'Leaning')).toBeInViewport({ ratio: 1 });
  });

  it('hides an element past the edge of the one axis a 45-degree rotated ancestor clips, and keeps one within it whole', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'PastStrip'));
    await expect(session.screen.getByRole('button', 'InStrip')).toBeInViewport({ ratio: 1 });
  });

  it('hides an element straddling a 45-degree rotated ancestor that clips one axis to no width, with a clip margin too, which applies only where both axes clip', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Straddling'));
    await expectOutOfView(session.screen.getByRole('button', 'StraddlingMargined'));
  });

  it('hides an element where the strips of two nested 45-degree rotated clips do not overlap or only meet along an edge, and keeps one where they overlap whole', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Apart'));
    await expectOutOfView(session.screen.getByRole('button', 'Touching'));
    await expect(session.screen.getByRole('button', 'Shared')).toBeInViewport({ ratio: 1 });
  });

  it('hides an element in the border of a clipping ancestor that a transform moves only along z', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'InBorder'));
  });

  it('counts an element under a perspective whole when all of it is inside the clipping ancestor a 3D turn tilts', async () => {
    await expect(session.screen.getByRole('button', 'Tilted')).toBeInViewport({ ratio: 1 });
  });

  it('counts only the part a rotated ancestor that clips one axis leaves of an element, not the box around that part', async () => {
    await expect(session.screen.getByRole('button', 'Halved')).toBeInViewport({ ratio: 0.4 });
    await expect(session.screen.getByRole('button', 'Halved')).not.toBeInViewport({ ratio: 0.6 });
  });

  it('clips a shape along the screen axis a rotated nested svg turns its one clipping axis to', async () => {
    await expectOutOfView(session.screen.getByRole('link', 'Sideways'));
  });

  it('clips a fixed element by an ancestor with paint containment at its overflow-clip-margin, as overflow: clip does', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Painted'));
    await expectOutOfView(session.screen.getByRole('button', 'Strict'));
    await expect(session.screen.getByRole('button', 'PaintedMargined')).toBeInViewport({ ratio: 1 });
  });

  it('clips a fixed element by an overflow ancestor that transform-style: preserve-3d or will-change: contain makes its containing block', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Preserved'));
    await expectOutOfView(session.screen.getByRole('button', 'WillContain'));
  });

  it('clips a fixed element by an ancestor whose will-change names transform in another case or with the -webkit- prefix', async () => {
    await expectOutOfView(session.screen.getByRole('button', 'Prefixed'));
    await expectOutOfView(session.screen.getByRole('button', 'Capital'));
  });

  it('counts an element in a modal dialog whole, whatever the ancestors around the dialog clip', async () => {
    await session.screen.evaluate(() => {
      document.querySelector('dialog')?.showModal();
      return null;
    });
    try {
      await expect(session.screen.getByRole('button', 'InDialog')).toBeInViewport({ ratio: 1 });
    } finally {
      await session.screen.evaluate(() => {
        document.querySelector('dialog')?.close();
        return null;
      });
    }
  });

  it('counts an element in an open popover whole, whatever the ancestors around the popover clip', async () => {
    await session.screen.evaluate(() => {
      document.getElementById('pop')?.showPopover();
      return null;
    });
    try {
      await expect(session.screen.getByRole('button', 'InPopover')).toBeInViewport({ ratio: 1 });
    } finally {
      await session.screen.evaluate(() => {
        document.getElementById('pop')?.hidePopover();
        return null;
      });
    }
  });

  it('clips by body only when html has non-visible overflow or either element has containment', async () => {
    await session.screen.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'body-probe';
      button.textContent = 'BodyProbe';
      button.style.cssText = 'position:relative;left:150px;width:40px;height:20px;padding:0;border:0;display:block';
      document.body.prepend(button);
      document.body.style.cssText = 'margin:0;width:100px;height:40px;overflow:hidden';
      return null;
    });
    try {
      const probe = session.screen.getByRole('button', 'BodyProbe');
      // Default html overflow: visible lets body's overflow propagate to the viewport.
      await expect(probe).toBeInViewport({ ratio: 1 });

      // Non-visible overflow on html stops propagation, so body clips at its own box.
      await session.screen.evaluate(() => {
        document.documentElement.style.overflow = 'hidden';
        return null;
      });
      await expectOutOfView(probe);

      // Containment on html also stops propagation.
      await session.screen.evaluate(() => {
        document.documentElement.style.overflow = '';
        document.documentElement.style.contain = 'layout';
        return null;
      });
      await expectOutOfView(probe);

      // Paint containment on body stops propagation and clips body itself even without overflow.
      await session.screen.evaluate(() => {
        document.documentElement.style.contain = '';
        document.body.style.overflow = '';
        document.body.style.contain = 'paint';
        return null;
      });
      await expectOutOfView(probe);
    } finally {
      await session.screen.evaluate(() => {
        document.getElementById('body-probe')?.remove();
        document.documentElement.style.cssText = '';
        document.body.style.cssText = '';
        return null;
      });
    }
  });

  it('clips by documentElement only under paint containment, inside its borders', async () => {
    await session.screen.evaluate(() => {
      const inside = document.createElement('button');
      inside.id = 'root-in';
      inside.textContent = 'RootIn';
      inside.style.cssText = 'position:relative;left:50px;width:30px;height:20px;padding:0;border:0;display:block';
      const outside = document.createElement('button');
      outside.id = 'root-out';
      outside.textContent = 'RootOut';
      outside.style.cssText = 'position:relative;left:105px;width:30px;height:20px;padding:0;border:0;display:block';
      document.body.prepend(outside);
      document.body.prepend(inside);
      document.documentElement.style.cssText = 'width:100px;height:60px;overflow:hidden';
      return null;
    });
    try {
      const inside = session.screen.getByRole('button', 'RootIn');
      const outside = session.screen.getByRole('button', 'RootOut');
      // Root overflow propagates to the viewport, so documentElement does not clip at 100px.
      await expect(outside).toBeInViewport({ ratio: 1 });

      // Paint containment on documentElement clips at its own padding box inside its borders.
      await session.screen.evaluate(() => {
        document.documentElement.style.cssText = 'width:100px;height:60px;border:10px solid;contain:paint';
        return null;
      });
      await expect(inside).toBeInViewport({ ratio: 1 });
      await expectOutOfView(outside);
    } finally {
      await session.screen.evaluate(() => {
        document.getElementById('root-in')?.remove();
        document.getElementById('root-out')?.remove();
        document.documentElement.style.cssText = '';
        return null;
      });
    }
  });
});
