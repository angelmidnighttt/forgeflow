import { Module } from '@nestjs/common';
import { IncidentStreamService } from './incident-stream.service.js';
import { StreamController } from './stream.controller.js';

/** The api's live stream of incident changes (Server-Sent Events). Not part of the worker. */
@Module({
  controllers: [StreamController],
  providers: [IncidentStreamService],
  exports: [IncidentStreamService],
})
export class StreamModule {}
