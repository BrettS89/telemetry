import express from 'express';
import axios from 'axios';
import { transformJaegerTracesForProduct } from './format-trace';
import { goldenMetricsMiddleware, startEventLoopLagSampler } from './express-golden-metrics';

const app = express();

startEventLoopLagSampler(1000);

app.use(goldenMetricsMiddleware);

app.use(express.json());

console.log(process.env.JAEGER_HOST);

const url = 'https://www.swapi.tech/api/people';

app.get('/test/:id', async (req, res) => {
  const { data } = await axios({
    method: 'GET',
    url: `${url}/${req.params.id}`,
  });

  res.json(data);
});

app.get('/traces', async (req, res) => {
  const { data } = await axios({
    method: 'GET',
    url: `${process.env.JAEGER_HOST}/api/traces?service=otel-api&limit=10`,
  });

  const response = transformJaegerTracesForProduct(data);

  res.json(response);
});

export { app };