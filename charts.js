/* 轻量 SVG 折线图：共享坐标轴、十字线、同 X 多序列 tooltip 和键盘方向键。 */
(function (root) {
  'use strict';
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function el(tag, attrs = {}, parent) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined) continue;
      if (key === 'text') node.textContent = value;
      else node.setAttribute(key, value);
    }
    if (parent) parent.appendChild(node);
    return node;
  }

  function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function niceMax(value) {
    if (value <= 5) return 5;
    const pow = Math.pow(10, Math.floor(Math.log10(value)));
    const n = value / pow;
    let step;
    if (n <= 1) step = 1;
    else if (n <= 2) step = 2;
    else if (n <= 5) step = 5;
    else step = 10;
    return step * pow;
  }

  function formatMinute(t) {
    const totalSeconds = Math.round(t * 60);
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function getTooltip() {
    let tip = document.getElementById('chartTooltip');
    if (!tip) {
      tip = document.createElement('div');
      tip.id = 'chartTooltip';
      tip.className = 'chart-tooltip';
      tip.hidden = true;
      document.body.appendChild(tip);
    }
    return tip;
  }

  function lineChart(container, options) {
    if (!container) return { setPlayhead() {}, destroy() {} };
    container.innerHTML = '';
    const width = Math.max(320, container.clientWidth || 720);
    const height = options.height || 286;
    const margin = { top: 18, right: 20, bottom: 38, left: 50 };
    const innerW = width - margin.left - margin.right;
    const innerH = height - margin.top - margin.bottom;
    const allX = options.series.flatMap((s) => s.values.map((d) => d.x));
    const xMin = options.xMin ?? Math.min(...allX, 0);
    const xMax = options.xMax ?? Math.max(...allX, 1);
    const dataMax = Math.max(
      ...options.series.flatMap((s) => s.values.map((d) => d.y)),
      ...(options.referenceLines || []).map((d) => d.y),
      1
    );
    const yMax = options.yMax || niceMax(dataMax * 1.08);
    const yMin = options.yMin || 0;

    const x = (v) => margin.left + ((v - xMin) / Math.max(0.001, xMax - xMin)) * innerW;
    const y = (v) => margin.top + innerH - ((v - yMin) / (yMax - yMin)) * innerH;

    const svg = el('svg', {
      viewBox: `0 0 ${width} ${height}`,
      role: 'img',
      'aria-label': options.ariaLabel || options.title || '折线图'
    });
    container.appendChild(svg);

    const textColor = cssVar('--text-2') || '#52514e';
    const mutedColor = cssVar('--muted') || '#898781';
    const gridColor = cssVar('--grid') || '#e1e0d9';
    const axisColor = cssVar('--axis') || '#c3c2b7';
    const surfaceColor = cssVar('--surface') || '#fcfcfb';

    // 网格与 Y 轴
    const tickCount = 5;
    for (let i = 0; i <= tickCount; i += 1) {
      const value = yMin + (yMax - yMin) * i / tickCount;
      const yy = y(value);
      el('line', { x1: margin.left, x2: width - margin.right, y1: yy, y2: yy, stroke: gridColor, 'stroke-width': 1 }, svg);
      el('text', {
        x: margin.left - 9,
        y: yy + 4,
        'text-anchor': 'end',
        fill: mutedColor,
        'font-size': 11,
        'font-variant-numeric': 'tabular-nums',
        text: options.yFormatter ? options.yFormatter(value) : Math.round(value).toLocaleString('zh-CN')
      }, svg);
    }

    // X 轴
    const xTickCount = Math.min(7, Math.round(xMax / 6) + 1);
    for (let i = 0; i < xTickCount; i += 1) {
      const value = xMin + (xMax - xMin) * i / Math.max(1, xTickCount - 1);
      const xx = x(value);
      el('line', { x1: xx, x2: xx, y1: margin.top + innerH, y2: margin.top + innerH + 4, stroke: axisColor, 'stroke-width': 1 }, svg);
      el('text', {
        x: xx,
        y: height - 12,
        'text-anchor': 'middle',
        fill: mutedColor,
        'font-size': 11,
        'font-variant-numeric': 'tabular-nums',
        text: options.xFormatter ? options.xFormatter(value) : `${Math.round(value)}m`
      }, svg);
    }

    // 参考线
    for (const ref of options.referenceLines || []) {
      const color = cssVar(ref.colorVar) || ref.color || mutedColor;
      const yy = y(ref.y);
      el('line', {
        x1: margin.left, x2: width - margin.right, y1: yy, y2: yy,
        stroke: color, 'stroke-width': ref.width || 1.5,
        'stroke-dasharray': ref.dashed ? '5 5' : undefined,
        opacity: ref.opacity || 0.9
      }, svg);
      if (ref.label) {
        const labelPosition = ref.labelPosition || 'right';
        const labelX = labelPosition === 'left' ? margin.left + 5 : width - margin.right - 4;
        const anchor = labelPosition === 'left' ? 'start' : 'end';
        el('text', {
          x: labelX,
          y: yy + (ref.labelDy ?? -6),
          'text-anchor': anchor,
          fill: color,
          stroke: surfaceColor,
          'stroke-width': 3,
          'paint-order': 'stroke',
          'font-size': 11,
          'font-weight': 700,
          text: ref.label
        }, svg);
      }
    }

    function pathFor(values) {
      return values.map((d, i) => `${i === 0 ? 'M' : 'L'}${x(d.x).toFixed(2)},${y(d.y).toFixed(2)}`).join(' ');
    }

    function areaFor(values) {
      if (!values.length) return '';
      return `${pathFor(values)} L${x(values[values.length - 1].x).toFixed(2)},${y(0)} L${x(values[0].x).toFixed(2)},${y(0)} Z`;
    }

    // 数据序列
    for (const series of options.series) {
      const color = cssVar(series.colorVar) || series.color || '#2a78d6';
      if (series.area) {
        el('path', { d: areaFor(series.values), fill: color, opacity: 0.1, stroke: 'none' }, svg);
      }
      el('path', {
        d: pathFor(series.values),
        fill: 'none',
        stroke: color,
        'stroke-width': 2,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round'
      }, svg);

      if (series.peakLabel) {
        const peak = series.values.reduce((best, d) => (d.y > best.y ? d : best), series.values[0]);
        if (peak) {
          const px = Math.min(width - margin.right - 42, Math.max(margin.left + 28, x(peak.x)));
          const py = Math.max(margin.top + 14, y(peak.y) - 12);
          el('rect', {
            x: px - 25, y: py - 14, width: 50, height: 19, rx: 9.5,
            fill: surfaceColor, stroke: gridColor, 'stroke-width': 1
          }, svg);
          el('text', {
            x: px, y: py - 1, 'text-anchor': 'middle',
            fill: textColor, 'font-size': 11, 'font-weight': 750,
            'font-variant-numeric': 'tabular-nums',
            text: series.peakLabelFormatter ? series.peakLabelFormatter(peak.y) : String(Math.round(peak.y))
          }, svg);
        }
      }

      const end = series.values[series.values.length - 1];
      if (end) {
        el('circle', { cx: x(end.x), cy: y(end.y), r: 4, fill: color, stroke: surfaceColor, 'stroke-width': 2 }, svg);
      }
    }

    // 回放游标
    const playGroup = el('g', { opacity: 0 }, svg);
    const playLine = el('line', { y1: margin.top, y2: margin.top + innerH, stroke: cssVar('--text') || '#0b0b0b', 'stroke-width': 1.5, opacity: 0.35 }, playGroup);
    const playDots = options.series.map((series) => el('circle', { r: 4.5, fill: cssVar(series.colorVar), stroke: surfaceColor, 'stroke-width': 2 }, playGroup));

    // Hover 十字线和点
    const hoverGroup = el('g', { opacity: 0 }, svg);
    const crossLine = el('line', { y1: margin.top, y2: margin.top + innerH, stroke: mutedColor, 'stroke-width': 1, 'stroke-dasharray': '3 4' }, hoverGroup);
    const hoverDots = options.series.map((series) => el('circle', { r: 5, fill: cssVar(series.colorVar), stroke: surfaceColor, 'stroke-width': 2 }, hoverGroup));

    const overlay = el('rect', {
      x: margin.left, y: margin.top, width: innerW, height: innerH,
      fill: 'transparent', tabindex: '0',
      'aria-label': `${options.ariaLabel || options.title || '图表'}，使用左右方向键查看各时间点数值`
    }, svg);

    const tip = getTooltip();
    let activeIndex = null;

    function nearestIndex(clientX) {
      const rect = svg.getBoundingClientRect();
      const scaledX = (clientX - rect.left) / rect.width * width;
      const dataX = xMin + (scaledX - margin.left) / innerW * (xMax - xMin);
      const firstValues = options.series[0]?.values || [];
      let best = 0;
      let bestDist = Infinity;
      firstValues.forEach((d, i) => {
        const dist = Math.abs(d.x - dataX);
        if (dist < bestDist) { bestDist = dist; best = i; }
      });
      return best;
    }

    function showIndex(index, clientX, clientY) {
      const firstValues = options.series[0]?.values || [];
      const point = firstValues[index];
      if (!point) return;
      activeIndex = index;
      const xx = x(point.x);
      crossLine.setAttribute('x1', xx);
      crossLine.setAttribute('x2', xx);
      hoverGroup.setAttribute('opacity', 1);

      tip.innerHTML = '';
      const title = document.createElement('div');
      title.className = 'tooltip-title';
      title.textContent = `T+${formatMinute(point.x)}`;
      tip.appendChild(title);

      options.series.forEach((series, i) => {
        const d = series.values[index];
        if (!d) return;
        const color = cssVar(series.colorVar) || series.color;
        hoverDots[i].setAttribute('cx', x(d.x));
        hoverDots[i].setAttribute('cy', y(d.y));
        hoverDots[i].setAttribute('opacity', 1);

        const row = document.createElement('div');
        row.className = 'tooltip-row';
        const name = document.createElement('span');
        name.className = 'tooltip-name';
        const key = document.createElement('span');
        key.className = 'tooltip-key';
        key.style.background = color;
        name.appendChild(key);
        name.appendChild(document.createTextNode(series.name));
        const value = document.createElement('strong');
        value.className = 'tooltip-value';
        value.textContent = options.tooltipFormatter ? options.tooltipFormatter(d.y, series, d) : `${Math.round(d.y)}${options.unit || ''}`;
        row.appendChild(name);
        row.appendChild(value);
        tip.appendChild(row);
      });

      tip.hidden = false;
      const rect = tip.getBoundingClientRect();
      let left = (clientX ?? 0) + 14;
      let top = (clientY ?? 0) + 14;
      if (left + rect.width > window.innerWidth - 10) left -= rect.width + 24;
      if (top + rect.height > window.innerHeight - 10) top -= rect.height + 24;
      tip.style.left = `${Math.max(8, left)}px`;
      tip.style.top = `${Math.max(8, top)}px`;
    }

    function hideHover() {
      activeIndex = null;
      hoverGroup.setAttribute('opacity', 0);
      tip.hidden = true;
    }

    overlay.addEventListener('pointermove', (event) => {
      const index = nearestIndex(event.clientX);
      showIndex(index, event.clientX, event.clientY);
    });
    overlay.addEventListener('pointerleave', hideHover);
    overlay.addEventListener('focus', () => {
      const index = activeIndex ?? Math.floor((options.series[0]?.values.length || 2) / 2);
      const rect = svg.getBoundingClientRect();
      const point = options.series[0].values[index];
      showIndex(index, rect.left + x(point.x) / width * rect.width, rect.top + 70);
    });
    overlay.addEventListener('blur', hideHover);
    overlay.addEventListener('keydown', (event) => {
      const len = options.series[0]?.values.length || 0;
      if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault();
        const current = activeIndex ?? 0;
        const next = Math.max(0, Math.min(len - 1, current + (event.key === 'ArrowRight' ? 1 : -1)));
        const rect = svg.getBoundingClientRect();
        const point = options.series[0].values[next];
        showIndex(next, rect.left + x(point.x) / width * rect.width, rect.top + 70);
      }
      if (event.key === 'Escape') hideHover();
    });

    return {
      setPlayhead(time) {
        if (time === null || time === undefined || Number.isNaN(time)) {
          playGroup.setAttribute('opacity', 0);
          return;
        }
        const xx = x(clampNumber(time, xMin, xMax));
        playLine.setAttribute('x1', xx);
        playLine.setAttribute('x2', xx);
        options.series.forEach((series, i) => {
          const nearest = series.values.reduce((best, d) => (Math.abs(d.x - time) < Math.abs(best.x - time) ? d : best), series.values[0]);
          if (nearest && playDots[i]) {
            playDots[i].setAttribute('cx', x(nearest.x));
            playDots[i].setAttribute('cy', y(nearest.y));
            playDots[i].setAttribute('opacity', 1);
          }
        });
        playGroup.setAttribute('opacity', 1);
      },
      destroy() {
        tip.hidden = true;
        container.innerHTML = '';
      }
    };
  }

  function clampNumber(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  root.Charts = { lineChart, formatMinute };
})(window);
