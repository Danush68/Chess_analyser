// Icons: Lucide (ISC licence, see vendor/LICENSE-lucide.txt). The drawings are the <symbol>s at the
// top of index.html; icon('flag') gives the HTML that shows one in the colour of the text around it.
export const icon = (name) => `<svg class="ico" aria-hidden="true"><use href="#i-${name}"/></svg>`;

// What the small round badge of each kind of move shows
export const LABEL_MARKS = {
  Brilliant: '!!', Tricky: '!?', Great: '!', Book: icon('book-open'), Best: icon('star'), Excellent: icon('check-check'), Good: icon('check'),
  Inaccuracy: '?!', Mistake: '?', Miss: icon('x'), Blunder: '??',
};

// The badge on the losing king: how the game ended
export const END_MARKS = { checkmate: '#', resignation: icon('flag'), abandonment: icon('flag'), time: icon('clock') };
