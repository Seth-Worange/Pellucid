import katex from 'katex';
import 'katex/dist/katex.min.css';

import { createMathContent } from '../../../../shared/math-content.tsx';

export default createMathContent(katex.renderToString, 400);
