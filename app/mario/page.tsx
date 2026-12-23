'use client';

import { useState } from 'react';

type Direction = 'up' | 'down' | 'left' | 'right';

export default function MarioGame() {
  const [playerPosition, setPlayerPosition] = useState({ x: 0, y: 0 });
  const [level, setLevel] = useState(1);
  const [score, setScore] = useState(0);
  const [isGameOver, setIsGameOver] = useState(false);

  function isObstacle(position: { x: number; y: number }) {
    return (position.x === 1 && position.y === 1) || (position.x === 3 && position.y === 1);
  }

  function handleMove(direction: Direction) {
    const newPosition = { ...playerPosition };
    if (direction === 'up') newPosition.y -= 1;
    if (direction === 'down') newPosition.y += 1;
    if (direction === 'left') newPosition.x -= 1;
    if (direction === 'right') newPosition.x += 1;
    setPlayerPosition(newPosition);
    if (isObstacle(newPosition)) setIsGameOver(true);
    if (newPosition.x === 4 && newPosition.y === 4) {
      setLevel((value) => value + 1);
      setScore((value) => value + 100);
      setPlayerPosition({ x: 0, y: 0 });
    }
  }

  function handleRestart() {
    setPlayerPosition({ x: 0, y: 0 });
    setLevel(1);
    setScore(0);
    setIsGameOver(false);
  }

  return (
    <main style={{ padding: 32, fontFamily: 'system-ui', textAlign: 'center' }}>
      <h1>Игра Mario — уровень {level}</h1>
      <p>Очки: {score}</p>
      {isGameOver ? (
        <div>
          <p>Вы проиграли!</p>
          <button onClick={handleRestart}>Начать заново</button>
        </div>
      ) : (
        <>
          <p>Дойдите до правого нижнего угла и избегайте препятствий.</p>
          <div aria-label="Игровое поле" style={{ display: 'grid', gridTemplateColumns: 'repeat(5, 48px)', gap: 4, justifyContent: 'center', margin: 20 }}>
            {Array.from({ length: 25 }, (_, index) => {
              const x = index % 5;
              const y = Math.floor(index / 5);
              const player = x === playerPosition.x && y === playerPosition.y;
              const obstacle = isObstacle({ x, y });
              return <span key={index} style={{ width: 48, height: 48, display: 'grid', placeItems: 'center', background: obstacle ? '#5d5ad9' : '#eeedff', color: obstacle ? 'white' : '#20243b', borderRadius: 6 }}>{player ? 'M' : obstacle ? 'X' : '·'}</span>;
            })}
          </div>
          <div><button onClick={() => handleMove('up')}>↑</button></div>
          <div><button onClick={() => handleMove('left')}>←</button><button onClick={() => handleMove('down')}>↓</button><button onClick={() => handleMove('right')}>→</button></div>
        </>
      )}
    </main>
  );
}
