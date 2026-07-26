import crypto from 'crypto';
import { Request, Response } from 'express';
import { env } from '../../config/env';
import { PaymentsService } from './payments.service';
import { NotificationsService } from '../notifications/notifications.service';
import { sendEmail } from '../notifications/channels/email.channel';
import { logger } from '../../utils/logger';
import type { PaystackWebhookEvent } from '../../types/payment.types';

const paymentsService = new PaymentsService();
const notificationsService = new NotificationsService();

/**
 * Paystack sends a HMAC-SHA512 signature in x-paystack-signature.
 * We MUST verify this before processing — prevents forged webhook calls.
 */
function verifySignature(rawBody: Buffer, signature: string): boolean {
  const hash = crypto
    .createHmac('sha512', env.PAYSTACK_SECRET_KEY)
    .update(rawBody)
    .digest('hex');
  return hash === signature;
}

export async function paystackWebhook(req: Request, res: Response): Promise<void> {
  const signature = req.headers['x-paystack-signature'] as string;

  if (!verifySignature(req.body, signature)) {
    logger.warn('Invalid Paystack webhook signature');
    res.status(400).json({ error: 'Invalid signature' });
    return;
  }

  // Respond to Paystack immediately — process async in background
  res.sendStatus(200);

  let event: PaystackWebhookEvent;
  try {
    event = JSON.parse(req.body.toString());
  } catch {
    logger.error('Failed to parse Paystack webhook body');
    return;
  }

  // Multi-project guard: skip events not originating from AssetHub.
  // Multiple projects share this Paystack account; metadata.project tells us
  // which project initiated the payment.
  if (event.data?.metadata?.project !== 'assethub') {
    logger.debug('Skipping Paystack event for other project', {
      event: event.event,
      reference: event.data?.reference,
      project: event.data?.metadata?.project,
    });
    return;
  }

  logger.info(`Paystack webhook: ${event.event}`, { reference: event.data?.reference });

  try {
    switch (event.event) {
      case 'charge.success': {
        const receipt = await paymentsService.handleSuccessfulPayment(event.data.reference, event.data);
        if (receipt) {
          await notificationsService.send({
            userId:   receipt.tenant_id,
            type:     'payment_received',
            title:    'Rent Payment Received',
            body:     `Payment of ₦${receipt.amount} received for ${receipt.property_title}. Ref: ${receipt.reference}.`,
            channels: receipt.whatsapp_opt_in ? ['whatsapp', 'email', 'push'] : ['sms', 'email', 'push'],
            phone:    receipt.phone_number,
            email:    receipt.tenant_email,
            fcmToken: receipt.fcm_token,
            data: {
              amount:    receipt.amount,
              property:  receipt.property_title,
              reference: receipt.reference,
            },
          });
        }
        break;
      }

      case 'transfer.failed':
      case 'transfer.reversed':
        logger.warn(`Transfer issue: ${event.event}`, { reference: event.data.reference });
        await sendEmail(
          env.ADMIN_EMAIL,
          `[AssetHub] Transfer ${event.event === 'transfer.failed' ? 'Failed' : 'Reversed'}`,
          `<p>Paystack reported <strong>${event.event}</strong> for reference <code>${event.data.reference}</code>.</p><p>Check the Paystack dashboard for details.</p>`
        );
        break;

      default:
        logger.debug(`Unhandled Paystack event: ${event.event}`);
    }
  } catch (err) {
    logger.error('Error processing Paystack webhook', err);
  }
}
