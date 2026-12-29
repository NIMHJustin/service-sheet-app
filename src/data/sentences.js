// Common sentences offered in every note and comment box. Keyed by the form group title;
// 'general' is offered everywhere, and in full in the final Comments box. Edit freely.

export const EZ_FLUSH_SENTENCE = 'O2 flush has no momentary release on this EZ Anesthesia machine; the flush stays on when pressed until it is turned off.';

export const SENTENCES = {
  general: [
    'Unit passed all testing and is certified for use.',
    'Unit cleaned and inspected; no issues found.',
    'Customer was informed of the findings.',
    'Recommend replacing the unit.',
    'Parts ordered; follow-up visit needed.',
    'Unit tagged out of service until repaired.',
    'Repaired on site and retested; passed.',
  ],
  'O2 piped-in connection': [
    'Check valve leaking; replaced.',
    'O2 hose cracked; replaced.',
    'DISS fitting worn; replaced.',
    'Wall connection checked; holding pressure.',
    EZ_FLUSH_SENTENCE,
  ],
  'Cylinder yoke(s)': [
    'Yoke gasket missing; replaced.',
    'Yoke gasket worn; replaced.',
    'Regulator gauge not reading correctly; recommend replacing.',
    'Cylinder empty at time of service.',
  ],
  'Flowmeter(s)': [
    'Flowmeter tube dirty; cleaned.',
    'Flowmeter float sticking; cleaned.',
    'Flow control knob loose; tightened.',
    'Flowmeter leaking at the seals; replaced gaskets.',
    'Flow rates verified against a calibrated flowmeter.',
  ],
  'Waste gas scavenging': [
    'Charcoal canisters weighed and dated.',
    'Canisters over weight limit; recommend replacing.',
    'Scavenging hose cracked; replaced.',
    'Active scavenging checked; working as designed.',
    'No scavenging present; recommend adding scavenging.',
  ],
  'O2 concentrator': [
    'Concentrator filters replaced.',
    'Concentrator O2 percentage within specification.',
    'Concentrator O2 percentage low; recommend service.',
  ],
  'Precision vaporizer': [
    'Vaporizer drained before testing.',
    'Vaporizer due for cleaning and calibration.',
  ],
  'Provisional inspection': [
    'Sight glass cloudy; recommend cleaning and calibration.',
    'Fill cap O-ring worn; replaced.',
    'Dial sticking; recommend cleaning and calibration.',
    'Leak at the fill assembly; replaced O-ring.',
    'Vaporizer body damaged; recommend replacing.',
  ],
  'Gaskets and seals': [
    'Absorber gaskets worn; replaced.',
    'Canister gasket replaced.',
  ],
  'Unidirectional valves': [
    'Valve disk sticking; cleaned.',
    'Valve dome cracked; replaced.',
    'Valve O-rings replaced.',
  ],
  'Pop-off valve': [
    'Pop-off valve sticking; cleaned.',
    'Pop-off valve replaced.',
  ],
  Manometer: [
    'Manometer not zeroing; recommend replacing.',
    'Manometer lens cracked; replaced.',
  ],
  Drain: [
    'Drain cleaned of debris.',
    'Drain seal replaced.',
  ],
};

// Sentences for one note box: the group's own first, then the general ones.
export function sentencesFor(group) {
  return [...new Set([...(SENTENCES[group] || []), ...SENTENCES.general])];
}

// Every sentence, for the final Comments box.
export function allSentences() {
  return [...new Set(Object.values(SENTENCES).flat())];
}
