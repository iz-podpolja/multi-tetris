import { ThreeElements } from '@react-three/fiber'

declare namespace global {
  namespace React {
    namespace JSX {
      // eslint-disable-next-line @typescript-eslint/no-empty-object-type
      interface IntrinsicElements extends ThreeElements {}
    }
  }
}

// eslint-disable-next-line import/no-anonymous-default-export
export default {}
