import { AwsQueryProtocol, XmlShapeDeserializer } from '@aws-sdk/core/protocols';
import { nativeRecoveryTime } from '../../../domain/services/native-recovery-time.js';

/** The SDK normally rolls February 30 into March. Validate this one status field before it becomes a Date. */
class RecoveryTimeDeserializer extends XmlShapeDeserializer {
  override readSchema(schema: Parameters<XmlShapeDeserializer['readSchema']>[0], value: unknown) {
    if (schema && typeof schema === 'object' && 'getMemberName' in schema
      && typeof schema.getMemberName === 'function' && schema.getMemberName() === 'LatestRestorableTime') {
      const timestamp = nativeRecoveryTime(value);
      return timestamp ? new Date(timestamp) : undefined;
    }
    return super.readSchema(schema, value);
  }
}

export class AuroraRecoveryProtocol extends AwsQueryProtocol {
  constructor(options: ConstructorParameters<typeof AwsQueryProtocol>[0]) {
    super(options);
    this.deserializer = new RecoveryTimeDeserializer(this.deserializer.settings);
  }
}
