import { testBodies } from './motion-bodies.mjs';

testBodies(['bird', 'trex', 'dragon', 'lizard', 'snake', 'snakeCurved', 'fish'], { moods: { bird: ['idle', 'walk', 'eat', 'fly'], dragon: ['idle', 'walk', 'trot', 'run', 'fly', 'eat'] } });
