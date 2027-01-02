import assert from 'node:assert/strict';
import { test } from 'node:test';

test('a displayed position maps past every SponsorBlock segment that precedes it', async () => {
    const { audioWrapper } = await import('../src/audio/AudioWrapper.js');
    const wrapper = audioWrapper as any;
    const intro = [{ start: 0, end: 14 }];

    assert.equal(wrapper.toSourcePosition(0, intro), 0, 'le début reste géré par le saut d’intro');
    assert.equal(wrapper.toSourcePosition(213, intro), 227, 'une intro de 14 s décale la position de 14 s');
    assert.equal(wrapper.toSourcePosition(213, []), 213);

    const introAndBreak = [{ start: 0, end: 10 }, { start: 100, end: 130 }, { start: 400, end: 420 }];
    assert.equal(wrapper.toSourcePosition(50, introAndBreak), 60, 'seul le passage déjà franchi compte');
    assert.equal(wrapper.toSourcePosition(95, introAndBreak), 135, 'franchir un second passage ajoute sa durée');
    assert.equal(wrapper.toSourcePosition(200, introAndBreak), 240, 'un passage situé après la position est ignoré');
});

test('the fallback trims whole resampled stereo frames without seeking on stdin', async () => {
    const { audioWrapper } = await import('../src/audio/AudioWrapper.js');
    const build = audioWrapper['buildYtdlpFfmpegArgs'].bind(audioWrapper);
    assert.deepEqual(build(0, []), [
        '-loglevel', 'warning', '-i', 'pipe:0', '-vn', '-f', 's16le', '-ar', '48000', '-ac', '2', 'pipe:1',
    ]);
    const args = build(1.001, [{ start: 0, end: 0.5 }, { start: 2, end: 3 }]);
    assert.ok(!args.includes('-ss'));
    const filters = args[args.indexOf('-af') + 1];
    assert.match(filters, /^aselect=.*between\(t,2,3\)/);
    assert.doesNotMatch(filters, /between\(t,0,/);
    assert.ok(filters.endsWith('aformat=sample_rates=48000:sample_fmts=s16:channel_layouts=stereo,' +
        'atrim=start_sample=48048,asetpts=N/SR/TB'));
    assert.ok(build(600, []).some(arg => arg.includes('atrim=start_sample=28800000,')));
});
