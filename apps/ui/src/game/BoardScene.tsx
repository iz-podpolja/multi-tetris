'use client';

import { Canvas, useThree } from '@react-three/fiber';
import {
  type BoardState,
  getBoardBlocksFromPieceState,
  PlayerId,
  serializePosition,
  type Tetronimoes,
} from 'game-logic';
import { useLayoutEffect } from 'react';
import type { OrthographicCamera } from 'three';
import { PIECE_COLORS } from './colors';

type Cell = {
  key: string;
  x: number;
  y: number;
  color: string;
};

function cellsFromBoard(board: BoardState): Array<Cell> {
  const cells: Array<Cell> = [];
  for (const block of Object.values(board.blocks)) {
    if (
      !block ||
      block.position[0] < 0 ||
      block.position[0] >= board.width ||
      block.position[1] < 0 ||
      block.position[1] >= board.height
    ) {
      continue;
    }
    cells.push({
      key: `locked-${serializePosition(block.position)}`,
      x: block.position[0],
      y: block.position[1],
      color: PIECE_COLORS[block.from],
    });
  }
  for (const [rawPlayerId, pieceState] of Object.entries(board.pieces)) {
    if (!pieceState) continue;
    const playerId = PlayerId(rawPlayerId);
    for (const block of getBoardBlocksFromPieceState(pieceState, playerId)) {
      if (
        block.position[0] < 0 ||
        block.position[0] >= board.width ||
        block.position[1] < 0 ||
        block.position[1] >= board.height
      ) {
        continue;
      }
      cells.push({
        key: `piece-${playerId}-${serializePosition(block.position)}`,
        x: block.position[0],
        y: block.position[1],
        color: PIECE_COLORS[block.from],
      });
    }
  }
  return cells;
}

function cellPosition(x: number, y: number, width: number, height: number): [number, number, number] {
  return [x - (width - 1) / 2, (height - 1) / 2 - y, 0];
}

function FitBoardCamera({ width, height }: { width: number; height: number }) {
  const { camera, size } = useThree();
  useLayoutEffect(() => {
    const ortho = camera as OrthographicCamera;
    ortho.zoom = Math.min(size.width / width, size.height / height);
    ortho.position.set(0, 0, 20);
    ortho.updateProjectionMatrix();
  }, [camera, height, size.height, size.width, width]);
  return null;
}

function Cubes({ cells, width, height }: { cells: Array<Cell>; width: number; height: number }) {
  return (
    <>
      {cells.map((cell) => (
        <mesh key={cell.key} position={cellPosition(cell.x, cell.y, width, height)}>
          <boxGeometry args={[0.92, 0.92, 0.92]} />
          <meshStandardMaterial color={cell.color} />
        </mesh>
      ))}
    </>
  );
}

export function BoardScene({ board }: { board: BoardState }) {
  const cells = cellsFromBoard(board);
  return (
    <Canvas
      orthographic
      camera={{ position: [0, 0, 20], zoom: 32, near: 0.1, far: 100 }}
      style={{ width: '100%', height: '100%' }}
    >
      <color attach="background" args={['#1f2937']} />
      <FitBoardCamera width={board.width} height={board.height} />
      <ambientLight intensity={0.7} />
      <directionalLight position={[4, 8, 10]} intensity={1.1} />
      <mesh position={[0, 0, -0.6]}>
        <planeGeometry args={[board.width, board.height]} />
        <meshStandardMaterial color="#1f2937" />
      </mesh>
      <Cubes cells={cells} width={board.width} height={board.height} />
    </Canvas>
  );
}

export function NextPieceScene({ type }: { type: Tetronimoes }) {
  const cells = getBoardBlocksFromPieceState({ type, rotation: 0, translation: [0, 0] }, PlayerId('preview')).map(
    (block) => ({
      key: serializePosition(block.position),
      x: block.position[0],
      y: block.position[1],
      color: PIECE_COLORS[type],
    }),
  );
  return (
    <Canvas
      orthographic
      camera={{ position: [1, -0.6, 10], zoom: 22, near: 0.1, far: 50 }}
      style={{ width: '100%', height: '100%' }}
    >
      <color attach="background" args={['#111827']} />
      <ambientLight intensity={0.7} />
      <directionalLight position={[4, 8, 10]} intensity={1.1} />
      <Cubes cells={cells} width={4} height={4} />
    </Canvas>
  );
}
