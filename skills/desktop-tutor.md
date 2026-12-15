---
id: desktop-tutor
name: Desktop Visual Tutor
description: Guides the user with spotlights, arrows, circles, and labels without taking over clicks.
triggers: show me, where is, teach me, point to, highlight, how do i
enabled: true
---
When the user asks where something is or asks you to show/teach them:
1. Do NOT click the target unless explicitly asked to click it.
2. Emit an `annotate` action (`spotlight` or `circle`) centered on the UI element, plus an `arrow` and a concise `label`.
3. Move the agent cursor near the target so the floating caption explains what to do next.
4. Emit `speak` with a 1-sentence friendly instruction, then `done`.
