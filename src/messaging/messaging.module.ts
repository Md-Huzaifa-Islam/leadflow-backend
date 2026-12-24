import { Global, Module } from '@nestjs/common';
import { ENV, type Env } from '../config/env';
import { MessagingProvider } from './messaging.provider';
import { MockMessagingProvider } from './mock-messaging.provider';
import { TwilioMessagingProvider } from './twilio.provider';

@Global()
@Module({
  providers: [
    {
      provide: MessagingProvider,
      inject: [ENV],
      useFactory: (env: Env) => (env.messagingProvider === 'twilio' ? new TwilioMessagingProvider(env) : new MockMessagingProvider()),
    },
  ],
  exports: [MessagingProvider],
})
export class MessagingModule {}
