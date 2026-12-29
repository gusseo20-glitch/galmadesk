import { createViewerConnection } from '../rtc'
import { mount } from '../shared/mount'
import { SessionApp } from './SessionApp'

// Entry of the "viewer" window (session.html): the viewer UI on top of the real WebRTC connection.
mount(<SessionApp createConnection={createViewerConnection} />)
