# Visual QA is mandatory for user-facing frontend work

Applies to main chats, scheduled runs, and all delegated workers. A passing
functional/e2e test is NOT visual QA. Rendering assertions and DOM checks do
not prove the page looks right.

After ANY change to user-facing UI (HTML, CSS, JS layout, icons, generated
images), before reporting the task done:

1. **Look at it.** Screenshot the actual rendered result in a real (headless)
   browser at every viewport class the change affects (phone width and desktop
   at minimum; plus each app state/mode the change touches: closed/open,
   overlay, editing, error, empty). Read the image back — do not ship a
   screenshot nobody viewed.
2. **Compare against the surrounding design.** New or modified controls must
   match the size, color, weight, spacing, and interaction treatment of their
   existing siblings. Screenshot the component in context next to those
   siblings, not in isolation. If the user names a style reference ("match the
   ✕ button"), verify pixel-level consistency against that reference.
3. **Check fit explicitly.** Text must not clip, overflow its container, or
   collide with frames/borders at the smallest supported viewport; measure
   bounding boxes (element vs container) and view the crop when in doubt.
   Overflow hidden can mask a defect — a clipped element in a screenshot is a
   failure even when scrollWidth checks pass.
4. **Own artifacts too.** Generated assets that a human will see (app icons,
   favicons, OG images, exported PDFs) get the same screenshot-and-inspect
   pass at the sizes they will actually be displayed.
5. **Iterate until clean.** If inspection reveals an inconsistency, fix and
   re-inspect in the same turn. Do not hand back work whose visible result has
   not been verified, and do not ask the user to be the visual reviewer.
6. **Clean up the evidence.** QA screenshots are scratch, not deliverables.
   Once a crop has been viewed and the check passes, delete it (temp-dir
   removals go through the approved deletion path) — in the same task, not
   "later". Never leave QA screenshots accumulating in temp dirs, and never
   commit throwaway inspection shots into the repo. Only keep images that are
   actual project deliverables (e.g. a repo's own harness output that it
   regenerates on each run, or assets the user asked for). State in the
   final cleanup line which QA shots were deleted.

The user should never have to report a visible defect (misfit text, mismatched
button style, broken layout) that a screenshot taken before completion would
have caught.
