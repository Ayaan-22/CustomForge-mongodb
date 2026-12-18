import './config/env.js';
import mongoose from 'mongoose';
import connectDB from './config/db.js';
import {createApp} from './app.js';
import {logger} from './middleware/logger.js';
import {closeRateLimitStore,connectRateLimitStore} from './config/rateLimit.js';
import {processOrderEmails} from './utils/orderEmailOutbox.js';
import {recoverStripeReservations} from './controllers/paymentController.js';

const app=createApp();
app.locals.startupReady=false;
const port=Number(process.env.PORT || (process.env.NODE_ENV==='production'?10000:5000));
if(!Number.isInteger(port)||port<1||port>65535)throw new Error('PORT must be a valid TCP port');

const server=app.listen(port,'0.0.0.0');
server.keepAliveTimeout=65000;
server.headersTimeout=70000;
server.on('listening',()=>logger.info('CustomForge MongoDB API listening',{host:'0.0.0.0',port,healthPath:'/healthz',readinessPath:'/readyz'}));
server.on('error',error=>{
  logger.error('HTTP listener failed',{code:error.code,message:error.message});
  void stop('listener-error',1);
});
server.on('clientError',(error,socket)=>{
  logger.warn('HTTP client connection error',{code:error.code,message:error.message});
  if(socket.writable)socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
});

let stopping=false;
let stopPromise=null;
let workerRun=null;
let startupPromise=null;
const startupAbort=new AbortController();

const runWorkers=()=>{
  if(stopping||workerRun||!app.locals.startupReady||mongoose.connection.readyState!==1)return;
  workerRun=Promise.allSettled([processOrderEmails(),recoverStripeReservations()])
    .then(results=>results.forEach((result,index)=>{
      if(result.status==='rejected')logger.error('Background recovery worker failed',{worker:index===0?'order-emails':'stripe-reservations',message:result.reason?.message||String(result.reason)});
    }))
    .finally(()=>{workerRun=null;});
};
const workerTimer=setInterval(runWorkers,15000).unref();

mongoose.connection.on('connected',()=>logger.info('MongoDB connection established'));
mongoose.connection.on('reconnected',()=>logger.info('MongoDB connection restored'));
mongoose.connection.on('disconnected',()=>logger.warn('MongoDB connection lost; API readiness is unavailable until reconnection'));
mongoose.connection.on('error',error=>logger.error('MongoDB connection error',{name:error.name,message:error.message}));

const wait=ms=>new Promise(resolve=>{
  const finish=()=>{
    clearTimeout(timer);
    startupAbort.signal.removeEventListener('abort',finish);
    resolve();
  };
  const timer=setTimeout(finish,ms);
  startupAbort.signal.addEventListener('abort',finish,{once:true});
});
const isPermanentStartupError=error=>
  error?.name==='MongoParseError'||
  error?.name==='MongoInvalidArgumentError'||
  /MONGO_URI must be configured|must run as a replica set or sharded cluster/i.test(error?.message||'');

async function connectDatabaseUntilReady(){
  let attempt=0;
  while(!stopping){
    try{
      await connectDB();
      const initializations=await Promise.allSettled(Object.values(mongoose.models).map(model=>model.init()));
      const failedInitialization=initializations.find(result=>result.status==='rejected');
      if(failedInitialization)throw failedInitialization.reason;
      if(stopping)break;
      app.locals.startupReady=true;
      logger.info('MongoDB is ready; API is accepting requests');
      runWorkers();
      return;
    }catch(error){
      app.locals.startupReady=false;
      await mongoose.disconnect().catch(()=>{});
      // Mongoose caches a rejected Model.init() promise. Clear only failed
      // initializations after disconnect so a transient index error can retry.
      const failedModels=Object.values(mongoose.models).filter(model=>model.$caught);
      for(const model of failedModels){model.$init=null;model.$caught=false;}
      if(failedModels.length)logger.warn('Reset failed MongoDB model initialization promises before retry',{models:failedModels.map(model=>model.modelName)});
      if(stopping)return;
      if(isPermanentStartupError(error)){
        logger.error('API cannot start because MongoDB configuration is invalid',{name:error.name,message:error.message});
        void stop('invalid-database-configuration',1);
        return;
      }
      attempt+=1;
      const delayMs=Math.min(1000*2**Math.min(attempt-1,5),30000);
      logger.warn('MongoDB is not ready; HTTP listener remains available and startup will retry',{attempt,retryInMs:delayMs,name:error.name,message:error.message});
      await wait(delayMs);
    }
  }
}

function stop(reason,exitCode=0){
  if(stopPromise)return stopPromise;
  stopping=true;
  startupAbort.abort();
  app.locals.startupReady=false;
  clearInterval(workerTimer);
  logger.info('Graceful shutdown started',{reason,exitCode});
  const forceExit=setTimeout(()=>{
    logger.error('Graceful shutdown exceeded its deadline; forcing process exit',{reason});
    process.exit(1);
  },25000);
  stopPromise=(async()=>{
    const httpClosed=new Promise(resolve=>{
      if(!server.listening)return resolve();
      server.close(error=>{
        if(error)logger.warn('HTTP listener close reported an error',{message:error.message});
        resolve();
      });
      server.closeIdleConnections?.();
    });
    await Promise.allSettled([
      httpClosed,
      startupPromise||Promise.resolve(),
      workerRun||Promise.resolve(),
      closeRateLimitStore(),
      mongoose.disconnect(),
    ]);
    clearTimeout(forceExit);
    logger.info('Graceful shutdown completed',{reason,exitCode});
    process.exitCode=exitCode;
  })();
  return stopPromise;
}

process.on('SIGTERM',()=>void stop('SIGTERM'));
process.on('SIGINT',()=>void stop('SIGINT'));
process.on('unhandledRejection',error=>{
  logger.error('Unhandled promise rejection; restarting the API process',{message:error?.message||String(error),stack:error?.stack});
  void stop('unhandled-rejection',1);
});
process.on('uncaughtException',error=>{
  logger.error('Uncaught exception; restarting the API process',{message:error.message,stack:error.stack});
  void stop('uncaught-exception',1);
});

logger.info('API process starting',{node:process.version,nodeEnv:process.env.NODE_ENV||'development'});
void connectRateLimitStore();
startupPromise=connectDatabaseUntilReady();
