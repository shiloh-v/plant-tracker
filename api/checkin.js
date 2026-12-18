// Vercel serverless function — photo check-in.
//
// One endpoint, two modes, no database writes (the caller saves whatever the
// user confirms, so nothing lands in the tracker without a human look):
//
//   mode: 'assess' — a batch of new photos + the user's plants (with a small
//     reference thumbnail each, when one exists). For every photo Claude
//     returns: which plant it is (or that it's new), how it looks now, and
//     what changed vs. the reference (repotted, moved, new growth, decline…).
//     Optional `containers` (stands, planters, beds holding several plants):
//     a photo that mainly shows one of those comes back as kind 'container'
//     with its containerId, so the app files it as that container's photo.
//
//   mode: 'group' — the photos Claude thought were new plants. Returns which
//     of them show the same individual plant (several angles of one pot), so
//     the app adds one new plant with all its photos instead of one per photo.
//
//   mode: 'report' — the confirmed per-photo results for the whole check-in.
//     Claude writes one short report: headline, what's new, what changed,
//     what needs attention, what's doing well.
//
// Used by the in-app 📸 Check-in flow (index.html). Any other client that
// has the passphrase (e.g. a Claude chat session) can call it the same way.
//
// Env: ANTHROPIC_API_KEY, PLANT_PASSPHRASE
import Anthropic from '@anthropic-ai/sdk';

const MODEL = 'claude-sonnet-5-5';
export const config = { maxDuration: 300 };

const HEALTH_VALUES = ['thriving', 'healthy', 'establishing', 'watch', 'struggling', 'critical'];
const CHANGE_KINDS = ['repotted', 'moved', 'new_growth', 'flowering', 'fruiting', 'decline', 'pests', 'pruned', 'other'];

const ASSESS_SCHEMA = {
  type: 'object',
  properties: {
    photos: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          uid:            { type: 'integer' },
          plantId:        { type: ['string', 'null'], description: 'Matched Plant ID, or null if no confident match / a new plant / not a plant.' },
          confidence:     { type: 'string', enum: ['high', 'medium', 'low', 'none'] },
          kind:           { type: 'string', enum: ['existing', 'new_plant', 'container', 'not_a_plant'] },
          containerId:    { type: ['string', 'null'], description: "For kind 'container': the matched Container ID. Null otherwise." },
          match_note:     { type: 'string', description: 'One short sentence: the visual cue behind the match (or why there is none).' },
          species_guess:  { type: 'string', description: 'Common name of what is visible. For new plants this becomes the suggested name.' },
          health:         { type: 'string', enum: HEALTH_VALUES },
          status_one_liner: { type: 'string', description: 'One short sentence on how the plant looks right now. No emojis, no care directives.' },
          changes: {
            type: 'array',
            description: 'Visible differences vs. the reference photo. Empty if none or no reference.',
            items: {
              type: 'object',
              properties: {
                kind:   { type: 'string', enum: CHANGE_KINDS },
                detail: { type: 'string' },
              },
              required: ['kind', 'detail'],
              additionalProperties: false,
            },
          },
          concern: { type: 'string', description: 'If something needs action, one short sentence naming the issue and the fix. Empty string otherwise.' },
        },
        required: ['uid', 'plantId', 'containerId', 'confidence', 'kind', 'match_note', 'species_guess', 'health', 'status_one_liner', 'changes', 'concern'],
        additionalProperties: false,
      },
    },
  },
  required: ['photos'],
  additionalProperties: false,
};

const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    headline: { type: 'string', description: 'One or two sentences summing up the check-in.' },
    new_things: { type: 'array', items: { type: 'string' }, description: 'New plants, repots, moves. One line each.' },
    changes:    { type: 'array', items: { type: 'string' }, description: 'Notable growth or decline since the last photos. One line each.' },
    needs_attention: {
      type: 'array',
      items: {
        type: 'object',
        properties: { plant: { type: 'string' }, issue: { type: 'string' }, action: { type: 'string' } },
        required: ['plant', 'issue', 'action'],
        additionalProperties: false,
      },
    },
    doing_well: { type: 'array', items: { type: 'string' }, description: 'Plant names (with a few words) that look good.' },
    not_photographed: { type: 'array', items: { type: 'string' }, description: 'Plants in scope with no photo this time, if worth mentioning. May be empty.' },
    answers: {
      type: 'array',
      description: "One entry per note/question the owner left on a plant. Empty if none.",
      items: {
        type: 'object',
        properties: { plant_id: { type: 'string', description: 'The id in square brackets on that result line.' }, plant: { type: 'string' }, question: { type: 'string' }, answer: { type: 'string' } },
        required: ['plant_id', 'plant', 'question', 'answer'],
        additionalProperties: false,
      },
    },
  },
  required: ['headline', 'new_things', 'changes', 'needs_attention', 'doing_well', 'not_photographed', 'answers'],
  additionalProperties: false,
};

const GROUP_SCHEMA = {
  type: 'object',
  properties: {
    groups: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          uids: { type: 'array', items: { type: 'integer' } },
          name: { type: 'string', description: 'Best common name for this plant.' },
        },
        required: ['uids', 'name'],
        additionalProperties: false,
      },
    },
  },
  required: ['groups'],
  additionalProperties: false,
};

function imgBlock(dataUrl) {
  const m = (dataUrl || '').match(/^data:(image\/[a-z]+);base64,(.+)$/);
  if (!m) throw new Error('Invalid dataUrl');
  return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
}

function plantLine(r) {
  const bits = [`Plant ID: ${r.id} — ${r.name}${r.sub ? ' (' + r.sub + ')' : ''}`];
  if (r.loc) bits.push(`location: ${r.loc}`);
  if (r.pot) bits.push(`pot: ${r.pot}`);
  if (r.container) bits.push(`in: ${r.container}`);
  if (r.health) bits.push(`last health: ${r.health}`);
  if (r.status) bits.push(`last status: ${String(r.status).slice(0, 140)}`);
  return bits.join(' · ');
}

async function callClaude(params) {
  const anthropic = new Anthropic();
  const message = await anthropic.beta.messages.create({
    model: MODEL,
    // Sonnet 5.5 thinks by default and thinking counts toward max_tokens.
    max_tokens: 16000,
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    ...params,
  });
  if (message.stop_reason === 'refusal') {
    const e = new Error('Claude declined this request');
    e.refusal = message.stop_details?.category || null;
    throw e;
  }
  const text = message.content.find(b => b.type === 'text')?.text || '';
  return { json: JSON.parse(text), usage: message.usage };
}

async function assess(body) {
  const { photos, references, scopeLabel } = body;
  const containers = Array.isArray(body.containers) ? body.containers : [];
  if (!Array.isArray(photos) || photos.length === 0) throw Object.assign(new Error('photos required'), { http: 400 });
  if (!Array.isArray(references) || references.length === 0) throw Object.assign(new Error('references required'), { http: 400 });

  // Reference set: every plant in scope as a text line, followed by its
  // latest photo when there is one. Cached so later batches of the same
  // check-in pay ~10% for it.
  const refContent = [{
    type: 'text',
    text: `The owner's plants${scopeLabel ? ' in ' + scopeLabel : ''}. Each line is a plant; a reference photo follows when one exists (it may be months old).`,
  }];
  for (const r of references) {
    refContent.push({ type: 'text', text: plantLine(r) });
    if (r.dataUrl) refContent.push(imgBlock(r.dataUrl));
  }
  if (containers.length) {
    refContent.push({
      type: 'text',
      text: "\nThe owner's containers: stands, planters and beds that each hold several plants. A reference photo follows when one exists.",
    });
    for (const c of containers) {
      const bits = [`Container ID: ${c.id} — ${c.label}`];
      if (c.kind) bits.push(c.kind);
      if (c.loc) bits.push(`location: ${c.loc}`);
      if (Array.isArray(c.plants) && c.plants.length) bits.push(`holds: ${c.plants.slice(0, 15).join(', ')}`);
      refContent.push({ type: 'text', text: bits.join(' · ') });
      if (c.dataUrl) refContent.push(imgBlock(c.dataUrl));
    }
  }
  refContent[refContent.length - 1].cache_control = { type: 'ephemeral' };

  const photoContent = [{
    type: 'text',
    text:
      '\nNew check-in photos follow. For each one:\n' +
      '1. Match it to one Plant ID above. Use leaf shape, colour, variegation, growth habit, pot and surroundings. ' +
      'Plants grow and get repotted, so a different pot or a bigger plant can still be a match. ' +
      'confidence: high = clearly that plant; medium = probable; low = a guess; none = no match. ' +
      'If two owned plants look alike (e.g. two of the same species), only say high when a distinguishing cue (pot, location, size) settles it.\n' +
      '2. kind: existing (matches an owned plant), new_plant (a plant not in the list — set plantId null), ' +
      (containers.length
        ? 'container (the photo is mainly of one of the containers above — the whole stand, planter or bed with several of its plants, not a close-up of one plant; set containerId and plantId null), '
        : '') +
      'or not_a_plant. containerId is null unless kind is container.\n' +
      '3. Describe the plant as it looks now (health + status_one_liner).\n' +
      '4. List visible changes vs. its reference photo: repotted (different pot), moved (clearly different spot), new_growth, flowering, fruiting, decline, pests, pruned, other.\n' +
      '5. concern: one short sentence only if something needs doing; otherwise an empty string.\n' +
      'Prefer null over a wrong match — the owner reviews anything that is not high confidence.',
  }];
  for (const p of photos) {
    photoContent.push({ type: 'text', text: `Photo uid=${p.uid}:` });
    photoContent.push(imgBlock(p.dataUrl));
  }

  const { json, usage } = await callClaude({
    output_config: { effort: 'low', format: { type: 'json_schema', schema: ASSESS_SCHEMA } },
    system: [{
      type: 'text',
      text:
        "You help a home gardener check in on their plants from a batch of phone photos. " +
        "You match each photo to the right plant, judge how it looks, and spot what changed. " +
        "Output strictly follows the JSON schema.",
      cache_control: { type: 'ephemeral' },
    }],
    messages: [{ role: 'user', content: [...refContent, ...photoContent] }],
  });
  return { photos: json.photos || [], usage };
}

async function group(body) {
  const { photos } = body;
  if (!Array.isArray(photos) || photos.length === 0) throw Object.assign(new Error('photos required'), { http: 400 });
  const content = [{
    type: 'text',
    text:
      'These photos were all judged to be plants the owner has not recorded yet. Several may show the SAME ' +
      'individual plant from different angles or distances. Group them: photos go together only when they show ' +
      'the same individual plant (same pot, same plant, same spot). Two plants of the same species in different ' +
      'pots are different groups. Every uid appears in exactly one group; a photo with no partner is a group of one.',
  }];
  for (const p of photos) {
    content.push({ type: 'text', text: `Photo uid=${p.uid}${p.guess ? ' (first guess: ' + p.guess + ')' : ''}:` });
    content.push(imgBlock(p.dataUrl));
  }
  const { json, usage } = await callClaude({
    output_config: { effort: 'low', format: { type: 'json_schema', schema: GROUP_SCHEMA } },
    messages: [{ role: 'user', content }],
  });
  return { groups: json.groups || [], usage };
}

async function report(body) {
  const { results, scopeLabel, notPhotographed, season, notePhotos } = body;
  if (!Array.isArray(results) || results.length === 0) throw Object.assign(new Error('results required'), { http: 400 });
  const lines = results.map(r => {
    const who = r.isNew ? `NEW PLANT (looks like ${r.species_guess || 'unknown'})` : `${r.name}${r.sub ? ' (' + r.sub + ')' : ''}`;
    const prior = r.priorHealth ? ` [before: ${r.priorHealth}${r.priorStatus ? ' — ' + String(r.priorStatus).slice(0, 100) : ''}]` : '';
    const ch = (r.changes || []).map(c => `${c.kind}: ${c.detail}`).join('; ');
    return `- ${r.id ? '[' + r.id + '] ' : ''}${who}${r.loc ? ' @ ' + r.loc : ''}: now ${r.health} — ${r.status_one_liner}${prior}` +
      (ch ? ` | changes: ${ch}` : '') + (r.concern ? ` | concern: ${r.concern}` : '') +
      (r.userNote ? ` | OWNER'S NOTE/QUESTION: "${String(r.userNote).slice(0, 400)}"` : '');
  });
  // Photos of the plants the owner asked about, so the answers can look
  const noteContent = [];
  for (const np of (Array.isArray(notePhotos) ? notePhotos.slice(0, 8) : [])) {
    noteContent.push({ type: 'text', text: `Photo of ${np.plant}:` });
    noteContent.push(imgBlock(np.dataUrl));
  }
  const { json, usage } = await callClaude({
    output_config: { effort: 'low', format: { type: 'json_schema', schema: REPORT_SCHEMA } },
    messages: [{
      role: 'user',
      content: [...noteContent, { type: 'text', text:
        `Write a short check-in report for a home gardener${scopeLabel ? ' covering ' + scopeLabel : ''}. ` +
        (season ? `Context: ${season}. ` : '') +
        'Be specific and plain-spoken, one line per item, no fluff. Only list a plant under needs_attention if it really needs action. ' +
        'Group similar items rather than repeating the same advice.\n\nResults:\n' + lines.join('\n') +
        (Array.isArray(notPhotographed) && notPhotographed.length
          ? '\n\nIn scope but not photographed this time: ' + notPhotographed.slice(0, 60).join(', ')
          : '') +
        '\n\nFor every OWNER\'S NOTE/QUESTION, add an entry to answers: answer it directly using the photo when there is one. ' +
        'If you are unsure (e.g. an ID from a seedling), say how confident you are and what to look for, or when, to confirm. ' +
        'If the note is just information (not a question), acknowledge it in a few words.' }],
    }],
  });
  return { report: json, usage };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-plant-key');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const passphrase = req.headers['x-plant-key'];
  if (!process.env.PLANT_PASSPHRASE) return res.status(500).json({ error: 'Server misconfigured: PLANT_PASSPHRASE not set' });
  if (!passphrase || passphrase !== process.env.PLANT_PASSPHRASE) return res.status(401).json({ error: 'Invalid passphrase' });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: 'Server misconfigured: ANTHROPIC_API_KEY not set' });

  const body = req.body || {};
  try {
    if (body.mode === 'assess') return res.status(200).json(await assess(body));
    if (body.mode === 'group') return res.status(200).json(await group(body));
    if (body.mode === 'report') return res.status(200).json(await report(body));
    return res.status(400).json({ error: "mode must be 'assess', 'group' or 'report'" });
  } catch (err) {
    if (err.http) return res.status(err.http).json({ error: err.message });
    if (err.refusal !== undefined) return res.status(502).json({ error: err.message, category: err.refusal });
    if (err instanceof SyntaxError) return res.status(502).json({ error: 'Failed to parse Claude JSON response' });
    if (err && typeof err.status === 'number') {
      console.error('Anthropic error:', err.status, err.message);
      return res.status(502).json({ error: 'Claude API error', status: err.status, message: err.message });
    }
    console.error('Unhandled error:', err);
    return res.status(500).json({ error: 'Internal error', message: err.message });
  }
}
