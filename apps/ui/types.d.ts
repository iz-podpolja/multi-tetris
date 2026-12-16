import { ThreeElements } from '@react-three/fiber';

declare namespace global {
  namespace React {
    namespace JSX {
      interface IntrinsicElements extends ThreeElements {}
    }
  }
}

export default {};
