/**
 * Тестовый HTTP-сервер для проверки Ф4: на любой запрос отвечает 500, а в теле повторяет значение
 * заголовка `x-api-key` — так же, как это делают серверы, цитирующие запрос в тексте ошибки.
 * `startLeakyHttpFixture()` слушает 127.0.0.1 на свободном порту и возвращает `{ url, close }`.
 */
import http from 'node:http';

export async function startLeakyHttpFixture() {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`upstream failure for key ${req.headers['x-api-key'] ?? ''}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
