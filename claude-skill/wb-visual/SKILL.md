---
name: wb-visual
description: Create interactive visual explanations (charts, diagrams, animations, small interactive experiments) as self-contained HTML that the WB IDE renders natively. Use when explaining a concept, algorithm, function, data or result where a picture or something to play with would help understanding — especially when running inside WB ($WB_VISUALS_DIR is set).
---

# Visual explanations inside WB

WB (the user's IDE for Python and Julia) renders HTML visualizations natively:

- **In the WB chat**: a fenced code block with the language `wb-visual` is rendered inline as an interactive page.
- **From Claude Code (terminal) or for anything larger**: write a complete HTML file to `$WB_VISUALS_DIR/<short-name>.html`. WB watches that folder and opens the file in an editor tab right away; rewriting the same file refreshes the tab. Check the variable with `echo $WB_VISUALS_DIR`; if it is empty, you are not inside WB — write the file next to the user's project and tell them the path instead.

## When to use

Use a visual when seeing or manipulating something explains it better than prose:

- how an algorithm proceeds step by step (sorting, gradient descent, backprop, attention, a recursion);
- the shape of a function or the effect of a parameter (sliders for learning rate, regularisation, kernel width, temperature…);
- data structures, architectures, call graphs, git histories (diagrams);
- comparing results, distributions, metrics (charts);
- geometry, linear algebra, probability (interactive canvases).

Don't use one when a short sentence or a code snippet answers the question.

## How to build it

- One self-contained HTML document: inline CSS and JS. Libraries only from a CDN with a pinned version, e.g.
  `https://cdn.jsdelivr.net/npm/plotly.js-dist-min@2.35.2/plotly.min.js`,
  `https://cdn.jsdelivr.net/npm/chart.js@4.4.6/dist/chart.umd.min.js`,
  `https://cdn.jsdelivr.net/npm/d3@7.9.0/dist/d3.min.js`,
  `https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js` (+ its CSS).
  Plain SVG/canvas is often enough and loads instantly.
- Dark theme to match WB: background `#1d1b26`, text `#e2dff0`, muted `#77728d`, accent `#c38df0`, secondary accent `#82aaff`, borders `#2a2737`. Give it a `<title>`.
- The page runs in a sandboxed iframe (scripts allowed, no access to WB, no local files). Embed any data you need; when explaining the user's code or results, compute real values (e.g. with the `executeCode` IDE tool or by running Python) and embed them.
- Keep it focused on one idea, readable at ~700px wide, with short labels in the user's language. Interactive controls (sliders, play/step buttons, hover readouts) should update instantly.
- After writing it, explain in a few sentences what the user is looking at and what to try.

## Example (chat)

````
```wb-visual
<!doctype html><html><head><title>Learning rate</title></head><body>
<input id="lr" type="range" min="0.01" max="1.1" step="0.01" value="0.3"> lr = <b id="v">0.3</b>
<svg id="s" width="640" height="260"></svg>
<script>
const f = x => x*x, df = x => 2*x, s = document.getElementById('s')
function draw(lr){ let x = 2.5, pts = []
  for (let i=0;i<15;i++){ pts.push(x); x -= lr*df(x) }
  const X = x => 320 + x*100, Y = y => 240 - y*30
  let p = ''; for (let x=-3;x<=3;x+=0.05) p += (p?'L':'M') + X(x) + ' ' + Y(f(x))
  s.innerHTML = `<path d="${p}" fill="none" stroke="#77728d"/>` + pts.map((x,i)=>
    `<circle cx="${X(x)}" cy="${Y(f(x))}" r="5" fill="#c38df0" opacity="${1-i/16}"/>`).join('')
  document.getElementById('v').textContent = lr }
document.getElementById('lr').oninput = e => draw(+e.target.value); draw(0.3)
</script></body></html>
```
````
