import React from 'react';
import {
  AbsoluteFill,
  Audio,
  Html5Video,
  Img,
  OffthreadVideo,
  Sequence,
  continueRender,
  delayRender,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from 'remotion';
import { buildSquirclePath, computeFrameScene } from '../timeline-scene.mjs';

const h = React.createElement;

const UI_FONT =
  '"Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif';
const MONO_FONT =
  '"Geist Mono", "ScreenKit Symbols", ui-monospace, SFMono-Regular, Menlo, monospace';

function buildOverlayFontFaceCss() {
  const interUrl = staticFile('fonts/InterVariable.woff2');
  const geistMonoUrl = staticFile('fonts/GeistMono-Variable.woff2');
  const symbolsUrl = staticFile('fonts/NotoSansSymbols2-Regular.ttf');
  return [
    `@font-face { font-family: "Inter"; font-style: normal; font-weight: 100 900; font-display: block; src: url("${interUrl}") format("woff2"); }`,
    `@font-face { font-family: "Geist Mono"; font-style: normal; font-weight: 100 900; font-display: block; src: url("${geistMonoUrl}") format("woff2"); }`,
    `@font-face { font-family: "ScreenKit Symbols"; font-style: normal; font-weight: 400 700; font-display: block; src: url("${symbolsUrl}") format("truetype"); }`,
  ].join('\n');
}

function renderTrafficLights() {
  const lights = [
    { fill: '#ff5f57', border: 'rgba(224, 68, 62, 0.68)' },
    { fill: '#febc2e', border: 'rgba(222, 161, 35, 0.68)' },
    { fill: '#28c840', border: 'rgba(26, 171, 41, 0.68)' },
  ];
  return h(
    'div',
    {
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        paddingLeft: 20,
        flexShrink: 0,
      },
    },
    ...lights.map((light, idx) =>
      h('span', {
        key: idx,
        style: {
          width: 12,
          height: 12,
          borderRadius: '50%',
          backgroundColor: light.fill,
          boxShadow: `inset 0 0 0 0.75px ${light.border}`,
          display: 'inline-block',
        },
      })
    )
  );
}

const GLASS_PILL_STYLE = {
  backgroundColor: 'rgba(255, 255, 255, 0.075)',
  boxShadow: 'inset 0 0.75px 0 rgba(255, 255, 255, 0.16), inset 0 0 0 0.75px rgba(255, 255, 255, 0.06)',
  borderRadius: 999,
};

function renderBrowserNavIcons() {
  return h(
    'div',
    {
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        marginLeft: 16,
        flexShrink: 0,
      },
    },
    h(
      'div',
      {
        style: {
          ...GLASS_PILL_STYLE,
          width: 32,
          height: 32,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        },
      },
      h(
        'svg',
        { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', style: { opacity: 0.72 } },
        h('path', {
          d: 'M7.5 2.25L3.75 6L7.5 9.75',
          stroke: '#f1f5f9',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        })
      )
    )
  );
}

function renderBrowserRightActions() {
  return h(
    'div',
    {
      style: {
        marginLeft: 'auto',
        paddingRight: 16,
        display: 'flex',
        alignItems: 'center',
        flexShrink: 0,
      },
    },
    h(
      'div',
      {
        style: {
          ...GLASS_PILL_STYLE,
          height: 32,
          padding: '0 12px',
          display: 'flex',
          alignItems: 'center',
          gap: 14,
        },
      },
      h(
        'svg',
        { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', style: { opacity: 0.72 } },
        h('path', {
          d: 'M6 2.25V9.75M2.25 6H9.75',
          stroke: '#f1f5f9',
          strokeWidth: 1.4,
          strokeLinecap: 'round',
        })
      ),
      h(
        'svg',
        { width: 13, height: 13, viewBox: '0 0 14 14', fill: 'none', style: { opacity: 0.68 } },
        h('rect', { x: 2.2, y: 4.2, width: 7.4, height: 7.4, rx: 1.8, stroke: '#f1f5f9', strokeWidth: 1.25 }),
        h('path', {
          d: 'M4.8 4.2V3.2C4.8 2.54 5.34 2 6 2H10.8C11.46 2 12 2.54 12 3.2V8C12 8.66 11.46 9.2 10.8 9.2H9.6',
          stroke: '#f1f5f9',
          strokeWidth: 1.25,
          strokeLinecap: 'round',
        })
      )
    )
  );
}

function renderTopChromeBar(windowChrome) {
  if (windowChrome.frame === 'macos') {
    return h(
      'div',
      {
        style: {
          position: 'absolute',
          left: 0,
          top: 0,
          width: windowChrome.outerRect.width,
          height: windowChrome.topBarHeight,
          backgroundColor: '#17181c',
          borderBottom: '1px solid rgba(255, 255, 255, 0.05)',
          display: 'flex',
          alignItems: 'center',
          boxSizing: 'border-box',
          userSelect: 'none',
        },
      },
      renderTrafficLights(),
      windowChrome.title
        ? h(
            'div',
            {
              style: {
                position: 'absolute',
                left: 96,
                right: 96,
                textAlign: 'center',
                color: 'rgba(241, 245, 249, 0.82)',
                fontFamily: UI_FONT,
                fontSize: 13,
                fontWeight: 500,
                letterSpacing: '-0.005em',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              },
            },
            windowChrome.title
          )
        : null
    );
  }

  if (windowChrome.frame === 'browser') {
    const addressText = windowChrome.title || 'app.local';
    return h(
      'div',
      {
        style: {
          position: 'absolute',
          left: 0,
          top: 0,
          width: windowChrome.outerRect.width,
          height: windowChrome.topBarHeight,
          backgroundColor: '#16171a',
          display: 'flex',
          alignItems: 'center',
          boxSizing: 'border-box',
          userSelect: 'none',
        },
      },
      renderTrafficLights(),
      renderBrowserNavIcons(),
      h(
        'div',
        {
          style: {
            ...GLASS_PILL_STYLE,
            position: 'absolute',
            left: '50%',
            transform: 'translateX(-50%)',
            minWidth: Math.min(420, Math.max(180, windowChrome.outerRect.width * 0.38)),
            maxWidth: Math.max(220, windowChrome.outerRect.width - 300),
            height: 32,
            padding: '0 18px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 7,
            color: 'rgba(241, 245, 249, 0.82)',
            fontFamily: UI_FONT,
            fontSize: 12.5,
            fontWeight: 450,
            letterSpacing: '-0.005em',
            whiteSpace: 'nowrap',
            overflow: 'hidden',
          },
        },
        h(
          'svg',
          {
            width: 10,
            height: 11,
            viewBox: '0 0 10 11',
            fill: 'none',
            style: { flexShrink: 0, opacity: 0.45 },
          },
          h('rect', {
            x: 1.5,
            y: 4.5,
            width: 7,
            height: 5.2,
            rx: 1.4,
            fill: '#cbd5e1',
          }),
          h('path', {
            d: 'M3.1 4.5V3.2C3.1 2.15 3.95 1.3 5 1.3C6.05 1.3 6.9 2.15 6.9 3.2V4.5',
            stroke: '#cbd5e1',
            strokeWidth: 1.2,
            strokeLinecap: 'round',
          })
        ),
        h(
          'span',
          {
            style: {
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            },
          },
          addressText
        )
      ),
      renderBrowserRightActions()
    );
  }

  if (windowChrome.frame === 'device') {
    return h(
      React.Fragment,
      null,
      h(
        'div',
        {
          style: {
            position: 'absolute',
            left: '50%',
            top: Math.max(6, (windowChrome.topBarHeight - 8) / 2),
            transform: 'translateX(-50%)',
            width: 68,
            height: 8,
            borderRadius: 999,
            backgroundColor: 'rgba(255, 255, 255, 0.14)',
          },
        }
      ),
      h(
        'div',
        {
          style: {
            position: 'absolute',
            left: '50%',
            bottom: Math.max(5, (windowChrome.bottomBarHeight - 4) / 2),
            transform: 'translateX(-50%)',
            width: Math.min(120, windowChrome.contentRect.width * 0.32),
            height: 4,
            borderRadius: 999,
            backgroundColor: 'rgba(255, 255, 255, 0.28)',
          },
        }
      )
    );
  }

  return null;
}

const MACOS_ARROW_UNIT = 17.3 / 28.2;

function renderCursorOverlay(cursor) {
  if (!cursor || cursor.hidden || cursor.color === 'transparent') return null;
  const combinedScale = cursor.scale * cursor.pressScale;

  if (cursor.style === 'dot') {
    const size = 18 * combinedScale;
    const unshadowed = cursor.shadow === false;
    return h('div', {
      'data-overlay': 'cursor',
      style: {
        position: 'absolute',
        left: cursor.x - size / 2,
        top: cursor.y - size / 2,
        width: size,
        height: size,
        borderRadius: '50%',
        backgroundColor: cursor.color ?? (cursor.pressed ? '#38bdf8' : 'rgba(255, 255, 255, 0.95)'),
        border: unshadowed
          ? 'none'
          : `${Math.max(1.5, 2 * cursor.scale)}px solid rgba(15, 23, 42, 0.9)`,
        boxShadow: unshadowed ? 'none' : '0 3px 10px rgba(0, 0, 0, 0.35)',
        pointerEvents: 'none',
      },
    });
  }

  if (cursor.style === 'finger') {
    // A soft translucent fingertip (about 38 CSS px, an adult fingertip's contact patch on a
    // phone), darker while pressed, with a fading trail while it moves.
    const multiplier = cursor.scaleMultiplier ?? 1;
    const diameter = 38 * (cursor.viewportScale ?? cursor.scale) * multiplier;
    const fill = cursor.color ?? 'rgba(255, 255, 255, 0.42)';
    const dot = (key, x, y, size, opacity, main) =>
      h('div', {
        key,
        'data-overlay': main ? 'cursor' : 'cursor-trail',
        style: {
          position: 'absolute',
          left: x - size / 2,
          top: y - size / 2,
          width: size,
          height: size,
          borderRadius: '50%',
          backgroundColor: fill,
          border: cursor.shadow === false ? 'none' : `${Math.max(1, 1.5 * cursor.scale)}px solid rgba(255, 255, 255, 0.8)`,
          boxShadow: cursor.shadow === false
            ? 'none'
            : `0 0 0 ${Math.max(0.5, 0.75 * cursor.scale)}px rgba(15, 23, 42, 0.28), 0 ${2 * cursor.scale}px ${10 * cursor.scale}px rgba(0, 0, 0, 0.28)`,
          boxSizing: 'border-box',
          opacity,
          pointerEvents: 'none',
        },
      });
    const trail = Array.isArray(cursor.trail) ? cursor.trail : [];
    return h(
      React.Fragment,
      null,
      ...trail.map((point, i) =>
        dot(`trail-${i}`, point.x, point.y, diameter * point.size, point.opacity * (cursor.opacity ?? 1), false)
      ),
      dot('finger', cursor.x, cursor.y, diameter * cursor.pressScale, cursor.opacity ?? 1, true)
    );
  }

  if (cursor.style === 'ring') {
    const size = 26 * combinedScale;
    return h('div', {
      'data-overlay': 'cursor',
      style: {
        position: 'absolute',
        left: cursor.x - size / 2,
        top: cursor.y - size / 2,
        width: size,
        height: size,
        borderRadius: '50%',
        backgroundColor: cursor.pressed ? 'rgba(56, 189, 248, 0.28)' : 'rgba(255, 255, 255, 0.12)',
        border: `${Math.max(2, 2.5 * cursor.scale)}px solid ${cursor.pressed ? '#38bdf8' : '#ffffff'}`,
        boxShadow: '0 2px 10px rgba(0, 0, 0, 0.38)',
        pointerEvents: 'none',
      },
    });
  }

  // Vector arrow cursor ('macos' and 'pointer') anchored with exact tip hotspot at (0, 0).
  // At cursor.scale 1 it is the size of macOS's own arrow: NSCursor.arrow measures 17.3 pt
  // from tip to tail including its white outline, and the path below spans 28.2 units with
  // its stroke. cursor.scale already carries the stage's device-pixel ratio.
  const arrowScale = combinedScale * MACOS_ARROW_UNIT;
  const fill = cursor.style === 'pointer' ? '#ffffff' : '#111827';
  const stroke = cursor.style === 'pointer' ? '#0f172a' : '#ffffff';

  return h(
    'div',
    {
      'data-overlay': 'cursor',
      style: {
        position: 'absolute',
        left: 0,
        top: 0,
        transformOrigin: '0 0',
        transform: `translate(${cursor.x}px, ${cursor.y}px) scale(${arrowScale})`,
        pointerEvents: 'none',
        filter: 'drop-shadow(0 2px 5px rgba(0, 0, 0, 0.42))',
      },
    },
    h(
      'svg',
      {
        width: 28,
        height: 32,
        viewBox: '0 0 28 32',
        fill: 'none',
        xmlns: 'http://www.w3.org/2000/svg',
        style: { display: 'block', overflow: 'visible' },
      },
      h('path', {
        d: 'M0 0L0 22.2L5.6 17.1L9.7 26.4L13.3 24.8L9.2 15.6L16.8 15.6L0 0Z',
        fill,
        stroke,
        strokeWidth: 1.8,
        strokeLinejoin: 'round',
      })
    )
  );
}

function renderRippleOverlay(ripple) {
  const diameter = ripple.radius * 2;
  return h('div', {
    key: ripple.key,
    'data-overlay': 'ripple',
    style: {
      position: 'absolute',
      left: ripple.x - ripple.radius,
      top: ripple.y - ripple.radius,
      width: diameter,
      height: diameter,
      borderRadius: '50%',
      border: `${ripple.strokeWidth}px solid ${ripple.color}`,
      backgroundColor: 'rgba(56, 189, 248, 0.08)',
      opacity: ripple.opacity,
      boxSizing: 'border-box',
      pointerEvents: 'none',
    },
  });
}

function hudPillStyle(scale, { opacity = 1, liftPx = 0, mono = false } = {}) {
  return {
    opacity,
    transform: liftPx ? `translateY(${liftPx}px)` : undefined,
    padding: `${13 * scale}px ${24 * scale}px`,
    borderRadius: 16 * scale,
    backgroundColor: 'rgba(12, 13, 16, 0.90)',
    boxShadow: '0 14px 34px rgba(0, 0, 0, 0.36)',
    color: '#ffffff',
    fontFamily: mono ? MONO_FONT : UI_FONT,
    fontSize: (mono ? 23 : 20) * scale,
    fontWeight: 600,
    letterSpacing: mono ? '0.03em' : '-0.01em',
    lineHeight: 1.15,
    whiteSpace: 'nowrap',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 11 * scale,
  };
}

function renderGesturePill(gesture) {
  const s = gesture.scale;
  return h(
    'div',
    {
      key: gesture.key,
      'data-overlay': 'gesture',
      style: hudPillStyle(s, { opacity: gesture.opacity }),
    },
    h(
      'svg',
      {
        width: 22 * s,
        height: 22 * s,
        viewBox: '0 0 24 24',
        fill: 'none',
        style: {
          flexShrink: 0,
          opacity: 0.95,
          transform: `rotate(${gesture.angleDeg}deg)`,
        },
      },
      gesture.kind === 'pinch'
        ? h('path', {
            d: 'M4 12H10M14 12H20M7 9L4 12L7 15M17 9L20 12L17 15',
            stroke: '#ffffff',
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          })
        : h('path', {
            d: 'M5 12H19M13 6L19 12L13 18',
            stroke: '#ffffff',
            strokeWidth: 2,
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
          })
    ),
    h('span', null, gesture.label)
  );
}

function estimatePortraitHudRows(gestures, keystrokes, safeWidth, scale) {
  const pillWidths = [
    ...gestures.map((g) => (96 + [...String(g.label ?? '')].length * 16) * scale),
    ...keystrokes.map((ks) => (64 + [...String(ks.label ?? '')].length * 16) * scale),
  ];
  const totalPills = pillWidths.length;
  if (totalPills === 0) return 0;
  if (totalPills === 1) return 1;

  const gap = 10 * scale;
  let simulatedRows = 1;
  let rowWidth = 0;
  for (const w of pillWidths) {
    if (rowWidth > 0 && rowWidth + gap + w > safeWidth) {
      simulatedRows += 1;
      rowWidth = w;
    } else {
      rowWidth = rowWidth > 0 ? rowWidth + gap + w : w;
    }
  }
  return Math.max(simulatedRows, Math.min(totalPills, Math.ceil((totalPills + 1) / 2)));
}

function renderBottomHud(gestures, keystrokes, hudAnchor) {
  if (!gestures.length && !keystrokes.length) return null;
  const s = (keystrokes[0] ?? gestures[0]).scale;
  const safeWidth = hudAnchor.width ?? hudAnchor.maxWidth ?? 720 * s;
  const safeLeft = hudAnchor.safeMargins?.left ?? hudAnchor.left ?? hudAnchor.centerX - safeWidth / 2;
  return h(
    'div',
    {
      'data-overlay': keystrokes.length ? 'keystrokes' : 'gesture-hud',
      style: {
        position: 'absolute',
        left: safeLeft,
        top: hudAnchor.bottomY,
        width: safeWidth,
        transform: 'translateY(-100%)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexWrap: hudAnchor.portrait ? 'wrap' : 'nowrap',
        gap: 10 * s,
        boxSizing: 'border-box',
        pointerEvents: 'none',
      },
    },
    ...gestures.map(renderGesturePill),
    ...keystrokes.map((ks) =>
      h(
        'div',
        {
          key: ks.key,
          style: hudPillStyle(ks.scale, {
            opacity: ks.opacity,
            liftPx: ks.liftPx,
            mono: true,
          }),
        },
        ks.label
      )
    )
  );
}

function renderCaptions(captions, hudAnchor, gestures = [], keystrokes = []) {
  if (!captions.length) return null;
  const s = captions[0].scale;
  const safeWidth = hudAnchor.width ?? hudAnchor.maxWidth ?? 720 * s;
  const safeLeft = hudAnchor.safeMargins?.left ?? hudAnchor.left ?? hudAnchor.centerX - safeWidth / 2;
  const gestureList = Array.isArray(gestures) ? gestures : [];
  const keystrokeList = Array.isArray(keystrokes) ? keystrokes : [];
  const hasHud = Array.isArray(gestures)
    ? gestureList.length > 0 || keystrokeList.length > 0
    : Boolean(gestures);

  let extraOffset = 0;
  if (hasHud) {
    if (hudAnchor.portrait) {
      const hudRows = Array.isArray(gestures)
        ? estimatePortraitHudRows(gestureList, keystrokeList, safeWidth, s)
        : 1;
      const rawOffset = (64 + Math.max(0, hudRows - 1) * 64) * s;
      const minTopY = (hudAnchor.safeMargins?.top ?? 120) + 80 * s;
      extraOffset = Math.min(rawOffset, Math.max(64 * s, hudAnchor.bottomY - minTopY));
    } else {
      extraOffset = 54 * s;
    }
  }

  return h(
    'div',
    {
      'data-overlay': 'captions',
      style: {
        position: 'absolute',
        left: safeLeft,
        top: hudAnchor.bottomY - extraOffset,
        width: safeWidth,
        transform: 'translateY(-100%)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6 * s,
        boxSizing: 'border-box',
        pointerEvents: 'none',
      },
    },
    ...captions.map((caption) =>
      h(
        'div',
        {
          key: caption.key,
          style: {
            padding: `${6 * s}px ${14 * s}px`,
            borderRadius: 8 * s,
            backgroundColor: 'rgba(9, 13, 22, 0.82)',
            color: '#f8fafc',
            fontFamily: UI_FONT,
            fontSize: 18 * s,
            fontWeight: 500,
            textAlign: 'center',
            whiteSpace: 'pre-line',
            overflowWrap: 'break-word',
            boxSizing: 'border-box',
            maxWidth: '100%',
          },
        },
        caption.text
      )
    )
  );
}

/** Depth-of-field stack: 12 masked backdrop blurs, then haze and vignette in the ground colour. */
function renderLens(lens) {
  if (!lens?.enabled) return null;
  const fill = { position: 'absolute', inset: 0 };
  // The container must stay free of opacity, filter and mask: any of them would cut the layers'
  // backdrop off from the camera stage below.
  return h(
    'div',
    {
      id: 'screen-kit-lens',
      'data-layer': 'lens',
      style: { ...fill, pointerEvents: 'none' },
    },
    ...lens.layers.map((layer, i) => {
      const backdropFilter = `blur(${layer.ownBlur.toFixed(3)}px)`;
      return h('div', {
        key: `lens-${i}`,
        style: {
          ...fill,
          backdropFilter,
          WebkitBackdropFilter: backdropFilter,
          maskImage: layer.mask,
          WebkitMaskImage: layer.mask,
        },
      });
    }),
    h('div', { key: 'haze', 'data-layer': 'lens-haze', style: { ...fill, background: lens.haze } }),
    h('div', { key: 'vignette', 'data-layer': 'lens-vignette', style: { ...fill, background: lens.vignette } })
  );
}

/**
 * Remotion 4 composition reading ONLY a validated `timeline` prop and staged media assets.
 */
export function TimelineComposition({ timeline, output, renderVideoElement = true }) {
  const frame = useCurrentFrame();
  const { fps, width, height } = useVideoConfig();
  const isDisplayP3 = (output?.colorSpace ?? timeline?.take?.colorSpace) === 'p3';
  const VideoElement = isDisplayP3 ? Html5Video : OffthreadVideo;
  const fontFaceCss = React.useMemo(() => buildOverlayFontFaceCss(), []);
  const [fontsHandle] = React.useState(() => delayRender('Load bundled overlay fonts'));
  React.useEffect(() => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      continueRender(fontsHandle);
    };
    const timer = setTimeout(finish, 3000);
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      Promise.allSettled([
        document.fonts.load('600 20px "Inter"'),
        document.fonts.load('600 23px "Geist Mono"'),
        document.fonts.load('400 23px "ScreenKit Symbols"'),
        document.fonts.ready,
      ]).finally(finish);
    } else {
      finish();
    }
    return () => {
      clearTimeout(timer);
    };
  }, [fontsHandle]);

  const scene = computeFrameScene(timeline, {
    frame,
    fps,
    width,
    height,
    mapAsset: staticFile,
  });

  const { stage, windowChrome, videoSrc, camera, lens, overlays, audioTracks } = scene;
  const fadeStyle = camera.fadeOpacity < 1 ? { opacity: camera.fadeOpacity } : {};
  const outerW = windowChrome.outerRect.width;
  const outerH = windowChrome.outerRect.height;
  const outerRadius = windowChrome.borderRadius;
  const hasRoundedCorners = outerRadius > 0.01;
  const squirclePath = React.useMemo(
    () => (hasRoundedCorners ? buildSquirclePath(outerW, outerH, outerRadius, 0.6) : ''),
    [hasRoundedCorners, outerW, outerH, outerRadius]
  );
  const squircleClipId = 'screen-kit-window-squircle';
  const rimGradId = 'screen-kit-window-rim-grad';
  const windowShadowFilter = windowChrome.shadow
    ? 'drop-shadow(0 28px 60px rgba(0, 0, 0, 0.34))'
    : 'none';

  return h(
    AbsoluteFill,
    {
      style: {
        backgroundColor: stage.background.fallbackColor,
        overflow: 'hidden',
        ...(stage.color === 'mono' ? { filter: 'grayscale(1)' } : {}),
      },
    },
    h('style', null, fontFaceCss),
    // Layer 1: Camera-transformed stage + window chrome + clean take video
    h(
      'div',
      {
        'data-layer': 'camera-stage',
        style: {
          position: 'absolute',
          left: 0,
          top: 0,
          width: stage.width,
          height: stage.height,
          transformOrigin: '0 0',
          transform: camera.cssTransform,
          overflow: 'hidden',
          ...stage.background.style,
          ...fadeStyle,
        },
      },
      stage.background.imageSrc
        ? h(Img, {
            src: stage.background.imageSrc,
            style: {
              position: 'absolute',
              left: 0,
              top: 0,
              width: '100%',
              height: '100%',
              objectFit: stage.background.imageFit ?? 'cover',
            },
          })
        : null,
      // Shadow wrapper follows the exact squircle silhouette via CSS drop-shadow
      h(
        'div',
        {
          'data-layer': 'window-shadow',
          style: {
            position: 'absolute',
            left: windowChrome.outerRect.x,
            top: windowChrome.outerRect.y,
            width: outerW,
            height: outerH,
            filter: windowShadowFilter,
          },
        },
        hasRoundedCorners
          ? h(
              'svg',
              {
                width: 0,
                height: 0,
                style: { position: 'absolute', pointerEvents: 'none' },
                'aria-hidden': 'true',
              },
              h(
                'defs',
                null,
                h(
                  'clipPath',
                  { id: squircleClipId, clipPathUnits: 'userSpaceOnUse' },
                  h('path', { d: squirclePath })
                )
              )
            )
          : null,
        h(
          'div',
          {
            'data-layer': 'window-frame',
            'data-frame-kind': windowChrome.frame,
            style: {
              position: 'absolute',
              left: 0,
              top: 0,
              width: outerW,
              height: outerH,
              ...(hasRoundedCorners
                ? { clipPath: `url(#${squircleClipId})` }
                : {}),
              backgroundColor:
                windowChrome.frame === 'none'
                  ? 'transparent'
                  : windowChrome.frame === 'device'
                    ? '#0b0f17'
                    : '#111318',
              overflow: 'hidden',
            },
          },
          renderTopChromeBar(windowChrome),
          h(
            'div',
            {
              'data-layer': 'viewport-content',
              style: {
                position: 'absolute',
                left: windowChrome.contentOffset.left,
                top: windowChrome.contentOffset.top,
                width: windowChrome.contentRect.width,
                height: windowChrome.contentRect.height,
                borderRadius: windowChrome.frame === 'device' ? Math.max(0, outerRadius - 12) : 0,
                overflow: 'hidden',
                backgroundColor: windowChrome.frame === 'none' ? 'transparent' : '#000000',
              },
            },
            renderVideoElement && videoSrc
              ? h(VideoElement, {
                  src: videoSrc,
                  muted: true,
                  style: {
                    width: '100%',
                    height: '100%',
                    objectFit: 'fill',
                    display: 'block',
                  },
                })
              : null
          ),
          windowChrome.frame === 'macos-inset' && windowChrome.trafficLights
            ? h(
                'div',
                {
                  'data-layer': 'inset-traffic-lights',
                  style: {
                    position: 'absolute',
                    left: windowChrome.trafficLights.x,
                    top: windowChrome.trafficLights.y,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 9,
                    pointerEvents: 'none',
                    zIndex: 5,
                  },
                },
                [
                  { bg: 'radial-gradient(circle at 35% 30%, #ff7b72 0%, #ff5f57 55%, #d9413a 100%)' },
                  { bg: 'radial-gradient(circle at 35% 30%, #ffd454 0%, #febc2e 55%, #d89614 100%)' },
                  { bg: 'radial-gradient(circle at 35% 30%, #4de065 0%, #28c840 55%, #1aa02e 100%)' },
                ].map((dot, idx) =>
                  h('span', {
                    key: idx,
                    style: {
                      width: 14,
                      height: 14,
                      borderRadius: 999,
                      background: dot.bg,
                      boxShadow: 'inset 0 0.5px 0.5px rgba(255, 255, 255, 0.35), inset 0 0 0 0.5px rgba(0, 0, 0, 0.28), 0 1px 2px rgba(0, 0, 0, 0.26)',
                    },
                  })
                )
              )
            : null
        ),
        // Precision vector double-hairline rim (dark outer edge + vertical specular inner edge)
        hasRoundedCorners
          ? h(
              'svg',
              {
                'data-layer': 'window-rim',
                width: outerW,
                height: outerH,
                viewBox: `0 0 ${outerW} ${outerH}`,
                fill: 'none',
                style: {
                  position: 'absolute',
                  left: 0,
                  top: 0,
                  pointerEvents: 'none',
                  overflow: 'visible',
                },
              },
              h(
                'defs',
                null,
                h(
                  'linearGradient',
                  { id: rimGradId, x1: '0', y1: '0', x2: '0', y2: '1' },
                  h('stop', { offset: '0%', stopColor: 'rgba(255, 255, 255, 0.18)' }),
                  h('stop', { offset: '22%', stopColor: 'rgba(255, 255, 255, 0.08)' }),
                  h('stop', { offset: '100%', stopColor: 'rgba(255, 255, 255, 0.04)' })
                )
              ),
              h('path', {
                d: squirclePath,
                stroke: `url(#${rimGradId})`,
                strokeWidth: 1.25,
                clipPath: `url(#${squircleClipId})`,
              })
            )
          : null
      )
    ),
    // Layer 2: Pointer overlays at constant scale. They belong to the shot, so they fade with it
    // and sit below the lens.
    h(
      AbsoluteFill,
      {
        'data-layer': 'pointer-overlays',
        style: { pointerEvents: 'none', overflow: 'hidden', ...fadeStyle },
      },
      ...overlays.ripples.map(renderRippleOverlay),
      renderCursorOverlay(overlays.cursor)
    ),
    // Layer 3: Optional depth-of-field lens (skip when shot is fully faded to bare ground so
    // software compositors do not accumulate rounding drift over an empty solid ground).
    camera.fadeOpacity > 0.001 ? renderLens(lens) : null,
    // Layer 4: Screen-space HUD, always sharp and above the lens
    h(
      AbsoluteFill,
      {
        'data-layer': 'screen-overlays',
        style: { pointerEvents: 'none', overflow: 'hidden' },
      },
      renderCaptions(
        overlays.captions,
        overlays.hudAnchor,
        overlays.gestures,
        overlays.keystrokes
      ),
      renderBottomHud(overlays.gestures, overlays.keystrokes, overlays.hudAnchor)
    ),
    // Layer 5: Optional timeline audio tracks
    ...audioTracks.map((track) =>
      h(
        Sequence,
        { key: track.id, from: track.startFrame },
        h(Audio, {
          src: track.resolvedSrc,
          volume: track.volume ?? 1,
        })
      )
    )
  );
}
