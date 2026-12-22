import { Galleries, shouldShowGalleries } from './Galleries'
import { ProductWindow } from './ProductWindow'

export function App(): React.JSX.Element {
  if (shouldShowGalleries()) {
    return <Galleries />
  }

  return <ProductWindow />
}
