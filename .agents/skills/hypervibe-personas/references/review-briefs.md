# Subagent persona review briefs

Use these bounded templates when spinning up a fresh-context reviewer to test a
proposal, PR, UX flow, or skill change. Pick **only the personas and lifecycle
stages** relevant to the change. Give the reviewer concrete artifacts (diff,
RFC, plan text, screenshots)—never include your own defense or expected verdict.

---

## Template 1: Feature / Architecture Scope Review

```markdown
You are reviewing a proposed Hypervibe change from the perspective of:
- **Persona:** <Solo Vibe Coder | Small Product Team | Consulting CTO Vibe Coder>
- **Site lifecycle stage:** <Stage 1 Prototype | Stage 2 Live | Stage 3 Growing>

Read only:
- `.agents/skills/hypervibe-personas/references/personas.md` (your persona section)
- `.agents/skills/hypervibe-personas/references/lifecycle-evolution.md`
- `docs/development/product.md#product-decisions-and-scope-gates`
- The proposal/diff below: <paths or inline excerpt>

Deliverable (concise, max 400 words):
1. **Verdict:** Ship as-is / Revise / Cut or rethink.
2. **Persona fit, lifecycle & fun check:** Does this solve a real problem at
   this stage without imposing Day-300 ceremony on Stage 1 or creating a
   dead-end trap for Stage 2/3? Does it keep shipping fun and put the right
   amount of decision-making on this persona (neither bureaucratic drag nor
   hiding real levers they need)?
3. **Top 3 concrete friction points or dealbreakers** in this persona's voice
   (cite exact fields, flags, defaults, or copy).
4. **Simplification opportunity:** What could be automated, defaulted, or
   removed to lower the complexity tax?

Stop once you return these findings.
```

---

## Template 2: UX, Approval Page & Copy Cold-Read

```markdown
You are doing a cold-read usability check as:
- **Persona:** <Non-Technical Client / App Owner | Solo Vibe Coder>
- **Situation:** <1-sentence goal, e.g. "Your CTO sent you a link to approve adding a database to your booking app.">

Read only:
- `.agents/skills/hypervibe-personas/references/personas.md` (your persona section)
- The screen / plan output / error message / skill excerpt attached: <paths or screenshots>

Do NOT assume how Hypervibe works internally. Answer strictly from what is shown:
1. Which app and environment do you think this affects?
2. What will happen and what will it cost if you approve or continue?
3. What is the one next action you would take—and what feels risky or confusing?
4. List any jargon, bureaucratic drag, hidden consequences, or missing context
   that would drain momentum or make you hesitate and ask a human for help.

Keep it under 300 words and stop once findings are returned.
```

---

## Template 3: Team & Client Handoff Continuity Audit

```markdown
You are auditing a Hypervibe workflow or spec change for multi-person
continuity as:
- **Persona:** <Small Product Team (Engineer #2 cloning on a new laptop) | Consulting CTO (handing off to a client's new developer 6 months later)>

Read only:
- `.agents/skills/hypervibe-personas/references/personas.md` (your persona section)
- The relevant files/diff: <paths>

Check specifically for:
1. Any state, secret, DNS ownership, or configuration trapped on one computer.
2. Any implicit knowledge or manual dashboard step not captured in committed
   repo files (`.hypervibe/spec.json`, `.hypervibe/bindings.json`, CI workflows).
3. Any blast-radius gap where a teammate or client's agent could accidentally
   mutate production, leak secrets across services, or drift staging from prod.
4. Whether graduation from starter defaults to team/production standards is
   clear and reversible.

Return a prioritized list of concrete gaps (file/behavior + impact) and stop.
```
