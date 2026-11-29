/**
 * Which octave family a song's tempo is in (scripts/bench/train-tempo-family.ts): a conditional
 * logit over the tempo candidates where any octave of the ranked BPM counts as right. A doubled or
 * halved tempo still puts notes on the right times; a 3:2 one does not, so estimateTempo picks the
 * family with this model and the BPM within it with TEMPO_MODEL.
 */
import type { TempoModel } from './tempomodel';

export const TEMPO_FAMILY_MODEL: TempoModel | null = {"w":[-0.27908,-0.12455,0.8057,0.93114,0.15548,1.32562,0.45376,0.76422,0.56422,-0.56404,-0.30766,-0.57129,0.12572,0.6755,0,0.42165,-0.56233],"mean":[-0.0552,0.4025,3.46573,1.91719,1.22807,4.966,0.2803,0.4236,0.59023,0.50615,0.7167,0.7182,0.68131,0.15758,1,0.57159,0.41845],"std":[0.63202,0.40771,2.03566,1.56779,0.93232,2.4033,0.16035,0.23347,0.26851,0.27768,0.24912,0.47155,0.46911,0.36435,0,0.28375,0.26016],"note":"trained on 1378 ranked songs (set id % 3 != 0), any octave of the ranked BPM counted as right; held-out 617: tempo errors other than an octave 11 -> 6"};
