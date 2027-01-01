import { t } from '../i18n/ui.mjs';
import * as task from './task.mjs';

export function assertTemplateOperation(params, operation) {
  task.assertTemplateOperation(params, operation, t);
}

export function assertTemplateCapability(capabilities, method, params) {
  task.assertTemplateCapability(capabilities, method, params, t);
}
