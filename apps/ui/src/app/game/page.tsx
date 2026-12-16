import { Canvas } from '@react-three/fiber';
import * as React from 'react';
export default function GamePage() {
  return (
    <div id="canvas-container">
      <Canvas>
        <ambientLight intensity={0.5} />
        <pointLight position={[10, 10, 10]} />
        <mesh>
          <boxGeometry />
          <meshStandardMaterial color="red" />
        </mesh>
      </Canvas>
    </div>
  );
}
