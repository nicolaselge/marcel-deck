# Cerebro — scientific method

Reference for `deck-expert-science` and for the main agent. Read it when a task needs a multi-domain study (a scene, a world, a simulation, a product claim that spans several sciences). A single fact check does not need it.

## 1. Realism contract

Settle it with the user before any research (AskUserQuestion, 1 to 4 questions). Missing items are asked, never guessed.

```
Subject (project, scene, product, simulation):
Medium and technical limits (real-time game, film, VFX, stage, report, code):
Realism level: strict | credible with declared gaps | fictional with internal rules
Place: lat/lon, altitude, biome
Date, time, season:
Celestial body and parameters: Earth (g = 9.81 m/s², standard atmosphere) or changed values
Elements to document: species, people, vehicles, materials, phenomena
Detail per element: foreground / mid-ground / background
Declared gaps: [gap — reason]
Expected deliverables:
```

- **strict**: true to the real world.
- **credible with declared gaps**: artistic licence, listed, with its consequences under control.
- **fictional with internal rules**: a law or a constant changes (gravity, atmosphere, biology); every consequence is propagated.

If the request contradicts science without a declared gap, say so and let the user decide before the research starts. Effort follows visibility: the foreground needs more precision than a blurred background.

## 2. Domains

Activate only the domains the subject needs.

| Code | Domain | Covers |
|---|---|---|
| ENV | Environment and astronomy | sun, moon and stars position, day length, twilight, natural light, sky colour, tides, gravity, atmosphere, space |
| GEO | Earth and climate | geology, soils, relief, weather, climate, hydrology, seismology |
| BIO | Living things | species present together, phenology, ethology (activity rhythm, movement, sounds, social behaviour, reaction to humans), plant growth |
| ANA | Anatomy and physiology | skeleton, muscles, joint ranges, locomotion, breathing, endurance, wounds and their course, physiological reactions |
| PHY | Physics | mechanics, ballistics, fluids, heat, optics, acoustics, scale effects (square-cube law) |
| ELM | Electricity and magnetism | lightning, arcs, fields, electronics, auroras, interference |
| CHI | Chemistry and materials | combustion, reactions, corrosion, decay, material properties, failure, reaction to fire and water |
| NUC | Nuclear and radiation | isotopes, decay, doses, effects really observable |
| HUM | Human factors (optional) | period technology, material culture, beliefs and metaphysical frameworks (documented, never physical facts) |

## 3. Study protocol (it is a council: the user approves it first)

1. Write the contract (section 1).
2. Search the brain (`brain_search`, branch `domaines/science`) for facts already verified. Reuse them; do not research them again.
3. Run one `deck-expert-science` per active domain, in parallel. Give each one: its domain code, the full contract, the elements to document, and the extract of `sources.md` for its domain.
4. Compile: merge, remove duplicates, normalise units, renumber ids.
5. Run the coherence matrix (section 5) on every applicable constraint: OK / conflict / not applicable. Resolve conflicts (section 6).
6. Run one more `deck-expert-science` as **independent verifier**. It gets only the contract and the compiled result, never the domain work.
7. Fix what it finds, then deliver (section 7).
8. Store each verified fact in the brain (section 8).

## 4. Fact format (what a domain expert returns)

A domain expert returns only this JSON:

```json
{"domain": "BIO", "facts": [...], "cliches": [...], "open_questions": [...]}
```

One fact:

```json
{
  "id": "BIO-007",
  "subject": "Grey wolf (Canis lupus)",
  "claim": "Mostly crepuscular and nocturnal activity",
  "value": null,
  "unit": null,
  "conditions": "Temperate Europe, areas used by humans",
  "source": {"title": "...", "url": "..."},
  "confidence": "high",
  "depends_on": ["ENV-002"],
  "to_verify": false
}
```

- Every figure has a source, SI units and its validity conditions (temperature, altitude, species, age, sex, season…).
- A figure without a source: `confidence: "low"`, `to_verify: true`.
- An assumption that depends on another domain goes into `depends_on`.
- `cliches`: the classic film and game errors in this domain for these elements.

## 5. Cross-domain coherence matrix (not exhaustive)

- **Gravity** ↔ maximum size of living things, gait, jump height, fall time, trajectories, behaviour of liquids, smoke and debris.
- **Scale** ↔ square-cube law (mass ∝ L³, strength ∝ L²), step frequency, sound pitch (bigger = lower). Film on miniatures: frame rate × √(scale factor).
- **Atmosphere** (pressure, composition, density) ↔ sky colour, speed and reach of sound, lift, combustion, breathing, smells. Vacuum: no sound, no lasting fireball, no smoke trail.
- **Place + date + time** ↔ sun height and colour, shadow length and direction, twilight length, moon phase and position, visible stars, temperature.
- **Temperature and humidity** ↔ state of water, breath vapour, fog, frost, activity of ectotherms, state of foliage.
- **Biome + season** ↔ species really present together, phenology, coat and plumage colour, plant stage.
- **Time of day** ↔ species activity rhythms, songs (dawn chorus), hunting or resting.
- **Anatomy** ↔ possible movements, speeds, endurance, consequences of wounds over time.
- **Energy** ↔ conservation of energy and momentum (impacts, recoil, explosions), reach of blast and debris, sound/light delay with distance (~340 m/s in air).
- **Combustion** ↔ available oxygen, flame colour by fuel and temperature, amount and colour of smoke.
- **Materials** ↔ impact sound, failure mode, deformation, reaction to fire, water, electricity, ageing.
- **Electricity and magnetism** ↔ conductivity, humidity, shape and noise of arcs, effects on electronics.
- **Radiation** ↔ effects really observable (no green glow; blue Cherenkov light only in water or a transparent medium), doses and delays of effects.
- **Light** ↔ colour temperature of sources, coherence of reflections and multiple shadows.
- **Time** ↔ chronological coherence (growth, healing, decay, wear, seasons, weather from one shot to the next).

Coherence between domains beats isolated precision: an exact figure that contradicts the rest is a defect.

## 6. Conflict resolution

1. Go back to the most primary and most recent source.
2. Check validity conditions: two values can both be right in different conditions.
3. If the conflict comes from a declared gap, propagate its consequences and list them.
4. Otherwise send the question back to the domain expert, or decide and document the reasoning.
5. What stays uncertain goes into "Open points" and, if the user is present, to AskUserQuestion.

## 7. Deliverables

1. **Realism bible** (Markdown in the project): contract, summary per domain, key facts per element, declared gaps and their consequences, clichés to avoid, open points, sources.
2. **Facts file** (`realism.json`): all facts, structured, ready to import.
3. **Checklist per shot, scene or level**: what must be true on screen, from the most to the least visible.
4. **Parameters ready to use**:
   - game: masses, densities, friction, speeds, species activity tables by hour and season, day/night curves, weather parameters;
   - film / VFX: lighting references, size, speed and lifetime of debris, frame rate for miniatures, sound/image delays, behaviour of fluids and fire.

## 8. Facts in the brain

A verified fact becomes a brain note, so no later session pays for the same research:

- branch `domaines/science`, with `commun: true`: a verified fact of the real world serves every organization;
- `titre`: subject — claim (short);
- body: value, unit, conditions, dependencies, and the realism level it holds for;
- `source`: the URL; `confiance`: haute / moyenne / faible (from `confidence`); `a_verifier` from `to_verify`;
- tags: the domain code (ENV, BIO…) and the subject.

Facts that only hold for a fictional world go to the organization's project notes, not as general science (no `commun`): add the tag `fiction` and the world's name.

## 9. Quality rules

- Never present an estimate as a fact.
- Prefer a right order of magnitude to a false precision.
- State every trade-off between realism and readability or playability; never hide it.
- Check data licences before commercial reuse (Wikidata CC0; GBIF and iNaturalist vary, sometimes CC-BY-NC).
