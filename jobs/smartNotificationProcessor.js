const cron = require('node-cron');
const { pool } = require('../db');
const { storage } = require('../middleware/als');
const { publishPersistedNotifications } = require('../utils/notificationHelpers');
const { runOperationalReminders } = require('../services/operationalReminderService');
const { runWithPostgresAdvisoryLock } = require('../utils/scheduledTaskLock');
const logger = require('../utils/logger');
let notificationTask = null;

async function runReminderPass(now = null) {
  return storage.run({isWebRequest:false,bypassRls:true,role:'system'},async()=>{
    const result = await runOperationalReminders({queryable:pool,publish:publishPersistedNotifications,now,
      onError:(error,companyId)=>logger.warn('Operational reminder company check failed',{companyId,error:error.message})});
    if(result.attendance || result.jobs || result.failedCompanies) logger.info('Operational reminder pass',result);
    return result;
  });
}
function startSmartNotificationProcessor() {
  if(notificationTask) return;
  const tick=()=>void runWithPostgresAdvisoryLock('daily-smart-notifications',()=>runReminderPass());
  // Check each company's configured policy, every five minutes; windows ensure
  // a late reminder never fires after its actual deadline. Mon-Sat matches the
  // existing business calendar; approved leave is excluded in the SQL.
  notificationTask=cron.schedule('*/5 * * * 1-6',tick,{timezone:'Asia/Kolkata'});
  tick(); // recover restart only within the real reminder window
}
function stopSmartNotificationProcessor(){
  notificationTask?.stop();
  notificationTask=null;
}
module.exports={startSmartNotificationProcessor,stopSmartNotificationProcessor,runReminderPass};
