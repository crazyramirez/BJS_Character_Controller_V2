import { testBodies } from './motion-bodies.mjs';

testBodies(['dog', 'horse', 'cat', 'fox', 'bear', 'giraffe', 'pig'], { moods: { dog: ['idle', 'walk', 'run', 'sit', 'lie_down', 'beg', 'eat', 'jump', 'death'], horse: ['walk', 'trot', 'eat', 'sit'], fox: ['walk', 'sit', 'lie_down', 'groom'] } });
