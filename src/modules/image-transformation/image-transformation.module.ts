import { Module } from '@nestjs/common';

import { ImageConversionService } from './image-conversion.service';
import { ImageTransformationController } from './image-transformation.controller';
import { SvgRasteriserService } from './svg-rasteriser.service';

@Module({
  controllers: [ImageTransformationController],
  providers: [ImageConversionService, SvgRasteriserService],
})
export class ImageTransformationModule {}
